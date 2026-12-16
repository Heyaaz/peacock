# T3 Code 구조 검토 — 피콕에 가져올 것

> 역사 문서: 이 문서는 이전 Electron 구현의 파일 경로와 구조를 인용한다. 현재 기준 구조는 `src-tauri/`(Rust 호스트)와 `src/native/`(Tauri 브리지)다.

- 검토 대상: `pingdotgg/t3code` 커밋 `43328e8f0a680a491c84995b398f5c635ff37a90` 분석 결과(희재 전달)
- 비교 기준: 피콕 `dev` `3ebdafd` (2026-12-05), 작업 트리 WIP 포함
- 방법: 소스 정적 읽기만. 테스트·앱 실행·패키징 없음. 아래 "근거"는 파일과 심볼이다.

## 한눈 요약

| # | T3 항목 | 피콕 현재 | 판정 |
|---|---|---|---|
| 1 | 실행 요청/실행 분리(outbox) | 원격 제어만 `operationId` 중복 제거. 로컬 명령·턴은 런타임이 소유하고 영속 outbox 없음 | 부분 |
| 2 | 다중 공급자 어댑터 | `AgentRouter` + GJC SDK·herdr 터미널·omp RPC·Antigravity ACP. Codex는 터미널 전용(채팅 없음) | 있음(Codex 채팅 제외) |
| 3 | 공급자 전환 문맥 이전 | 전환 기능 자체가 없음. `forkSession`은 같은 런타임 안에서만 | 없음 |
| 4 | worktree 격리 + 숨은 ref 체크포인트 | 세션별 worktree 격리 O, 턴 기준 tree O(메모리), 숨은 ref·복원·대화 상태 체크포인트 X | 부분 |
| 5 | 클라이언트 연결(backoff/probe/폐기) | backoff+jitter, 커서 replay, resync, 기기 폐기 시 스트림 종료 O. 성공 즉시 attempt=0, foreground 무조건 재연결 | 있음(미세 2건) |
| 6 | 출력 폭주 제어 | 1000프레임 버퍼·1MiB backpressure·30초 정체 드롭·resync, 16행 delta, 도구 본문 preview+artifact | 부분(큰 프레임 1건) |
| 7 | SQLite WAL/reader pool | 검색 인덱스만 `node:sqlite`, 기본 journal, 단일 연결 | 해당 없음 |
| 8 | 예약·다단계 워크플로 영속 | launchd 자동화 + 잠금 + 보충 실행 O. 다단계 승인 워크플로는 GJC 런타임 소유 | 부분 |
| 9 | 권한 scope/폐기 | `Record<RemoteOperationName, RemotePermission>` 강제, 폐기 시 열린 스트림 종료, dispose 완전성 테스트 | 있음(DPoP 없음) |
| 10 | 서명 URL | artifact는 인증된 operation id로만, workspace 파일은 realpath 봉쇄. URL 서명 자체가 없음 | 해당 없음 |
| 11 | 관측/개인정보 | 앱 텔레메트리 없음. GJC 설정의 opt-in 스위치만 | 없음(추가 불필요) |
| 12 | 테스트 전략 | 공급자 replay fixture, 재접속·폐기·dispose·성능 테스트 O. 전송량 예산 게이트는 없음 | 있음 |

---

## 항목별 근거

### 1. 실행 요청과 실행의 분리 — 부분

- **있는 것**: 원격 조작은 `operationId`로 한 논리 명령을 식별한다. 같은 ID의 재요청은 저장된 결과를 재생하고, 동시 요청은 진행 중인 실행에 합류한다. 결과는 기기+ID 키로 최근 256건, 10분 보관한다.
  - `electron/remote/server.ts` 상단 규칙 3, `runControl` / `executeControl`, `OPERATION_LOG_LIMIT` / `OPERATION_LOG_TTL_MS`
  - `shared/remote-protocol.ts` `RemoteOperationOutcome`
- **없는 것**: 앱 로컬 명령을 DB 트랜잭션 하나로 "상태 변경 + 실행 예정"에 커밋하고 워커가 집행하는 구조. 피콕은 단일 프로세스 데스크톱 앱이고, 실행은 GJC/omp/Antigravity 런타임이 소유한다. 앱이 죽으면 접수 기록이 사라진다.
- **상태 분리**: `SessionStatus`는 `starting|idle|running|waiting|failed|unknown`뿐이다(`shared/agent-contract.ts:199`). T3의 "명령 접수 / 응답 종료 / 체크포인트 저장 완료 / 스레드 정리 완료"에 해당하는 별개 상태는 없다. `MessageDelivery`도 `prompt|steer|not_executed` 세 가지다.
- **판단**: T3 전체 구조를 이식할 이유는 없다. 실제 위험은 하나 — 호스트가 재시작하면 원격 영수증이 사라져, 응답을 못 받은 폰이 같은 `operationId`로 재시도할 때 명령이 두 번 실행될 수 있다. 영수증만 영속화하면 이 위험은 줄어든다(아래 P1-3).

### 2. 다중 공급자 어댑터 — 있음, Codex 채팅만 없음

- 공급자별 컨트롤러를 `AgentRouter` 뒤에 세우고 공통 `AgentSession`·`AgentEvent`·capability로 정규화한다.
  - `electron/agent-host.ts` (`AgentHost` + facet), `electron/agent-router.ts` (`registerRuntime`, `claimSession`, facet 거부)
  - GJC: `electron/gjc-sdk-controller.ts` / `gjc-sdk-*.ts`
  - 터미널 에이전트: `electron/herdr-core/agent-controller.ts` (Claude Code, omp, Codex, shell)
  - omp RPC: `electron/omp-rpc/` (`omp --mode rpc-ui`)
  - Antigravity ACP: `electron/antigravity-acp/` (`agy acp`)
- **Codex만 구조화 채팅이 없다**: 터미널로만 실행되고 transcript 파서도 없다. `agent-controller.ts:739` 주석이 "Claude Code와 omp만 기록을 남긴다(채팅·폰·검색), shell과 codex는 아니다"라고 못박고, `herdr-core/transcript/transcripts.ts`의 `TranscriptFormat`도 `"claude" | "omp"`뿐이다.
- **판단**: T3처럼 Codex app-server RPC 어댑터를 붙이면 Codex도 채팅·폰·검색에 나온다. 기능 공백은 분명하지만 제품 결정(Codex를 채팅으로 볼 필요가 있는가)과 버전 의존성이 먼저다.

### 3. 공급자 전환 시 문맥 이전 — 없음

- 세션 도중 다른 공급자로 옮기는 기능이 없다. `forkSession`은 같은 런타임의 기록에서 갈라질 뿐이고, `handoff`라는 이름은 퀵 입력 창에만 쓰인다(`electron/main.ts:512`).
- T3의 예산 설계(기본 16,000토큰, 64,000바이트 상한, 최초 요청·최근 대화·중요 결과 우선, 숨은 추론·실행 중 도구 상태 제외)를 그대로 쓸 근거는 아직 없다. 피콕 모델별 컨텍스트가 달라 기본값도 다시 정해야 한다.
- **판단**: 새 제품 기능이다. 넣기로 하면 별도 설계가 맞고, 지금 코드에 끼워 넣을 구멍은 없다.

### 4. 작업별 worktree + 숨은 ref 체크포인트 — 부분

- **있는 것**
  - 세션별 `isolation: "workspace" | "worktree"` (`shared/agent-contract.ts:1349`), worktree 생성·정리·삭제 확인은 `electron/worktree-service.ts`, `electron/session-worktree-removal.ts`. 삭제는 사용자가 본 계획을 세션 종료 후 다시 읽어 일치할 때만 수행한다.
  - 턴 시작 시 Git tree를 만들어 턴 diff 기준으로 쓴다(`electron/turn-baselines.ts`). 저장소 index를 건드리지 않고 임시 index 사본을 쓴다.
- **없는 것**
  - 숨은 ref에 체크포인트를 남기지 않는다. tree id는 **메모리에만** 있고 재시작하면 사라진다(파일 상단 주석이 이유를 설명한다).
  - 파일 복원 + 대화 상태 복원을 묶은 "턴 되돌리기"가 없다. 복원 실패 시 역순 보상도 해당 없음.
- **판단**: T3의 숨은 ref는 "앱이 꺼져도 체크포인트가 남는다"는 장점이 있다. 피콕에 넣는다면 턴 경계에 ref를 쓰고, 복원은 파일만/대화까지 중 하나를 먼저 정해야 한다.

### 5. 클라이언트 연결 — 있음, 미세 2건

- **있는 것**
  - 지수 backoff + jitter, 상한 15초: `src/remote/client.ts:118` `nextReconnectDelay`
  - 마지막으로 실제 받은 sequence에서 재개, 버퍼를 벗어나면 `resync` 요청: 같은 파일의 stream 처리, `src/remote/client.test.ts` "resumes from the last sequence it actually saw"
  - 기기 폐기 시 서버가 열린 스트림을 닫고 `revoked`를 보낸다: `electron/remote/server.ts` `closeDeviceStreams`, `devices.subscribe`; 클라이언트는 `revoked`에서 재시도를 멈춘다.
  - 앱 foreground 복귀 시 `resume()`: `client.ts:881`
- **미세 결함**
  1. 스트림이 열리면 `attempt = 0`으로 즉시 초기화한다(`client.ts:742`). 연결이 붙었다가 바로 끊기는 호스트라면 1초 간격 재시도가 반복된다. T3처럼 "30초 이상 유지된 뒤 초기화"가 안전하다.
  2. `resume()`은 건강한 스트림도 닫고 새로 연다. T3는 probe 후 교체한다. 현재는 snapshot을 다시 받으므로 데이터 손실은 없지만, 불필요한 재연결이 한 번 생긴다.

### 6. 출력 폭주 제어 — 부분, 대부분 다른 방식으로 해결됨

- **있는 것**
  - 데스크톱 이벤트: 1000프레임 replay 버퍼, 1MiB 쓰기 큐 초과 시 drain 대기, 30초 넘게 막힌 클라이언트는 드롭, 버퍼를 벗어나면 `resync` 프레임(`electron/desktop-event-stream.ts` `EVENT_BUFFER_LIMIT`, `MAX_STREAM_BUFFER_BYTES`, `STALLED_STREAM_MS`).
  - 원격: 같은 패턴 + 기기별 transcript delta(`electron/remote/server.ts`).
  - transcript: 바뀐 행 16개 이하면 `appended`, 많으면 `synced`(설계 문서 5.5). 첫 읽기는 끝 16MiB만(`transcripts.ts:30`).
  - 도구 본문: 전달 직전에 1KB/2KB를 넘으면 256/512바이트 preview + artifact id로 바꾼다(`electron/transcript-body-preview.ts`). 전체 본문은 artifact 조회로 64MB 상한(`gjc-sdk-files.ts:153`).
- **남은 것**: `transcript.synced` 한 프레임이 수 MB일 수 있고, 코드 주석도 그 경우를 명시적으로 허용한다. 그 프레임 하나가 뒤의 모든 이벤트를 최대 30초 막고, 그 사이 클라이언트는 드롭될 수 있다. T3의 100ms 병합·16KB tail 교체까지 갈 필요는 없고, 큰 sync를 페이지로 나누거나 프레임 상한을 두면 충분하다.

### 7. SQLite WAL / reader pool — 해당 없음

- SQLite는 생산성 검색 인덱스 하나에만 쓴다(`electron/productivity-service.ts:6,31`, DB 경로는 `main.ts:763`). WAL·synchronous·checkpoint worker·reader pool 설정은 없다. 기본 journal, 단일 연결이다.
- 피콕의 주 저장소는 JSON 파일이고(원자적 rename: `desktop-state-store.ts`), 이벤트 DB도 없다. 검색 인덱스 규모에서 WAL이 필요한 동시성은 아직 없다.
- **판단**: 지금은 손대지 않는다. 나중에 검색이 커지거나 다중 리더가 생기면 `journal_mode=WAL`, `busy_timeout`부터.

### 8. 예약·다단계 워크플로 — 부분

- **있는 것**: launchd 기반 자동화, 정의/실행 이력 영속, 잠금 소유자 확인, 7일 보충 실행 정책, 재시작 후 복구(`electron/automation-service.ts`, `automation-worker.ts`).
- **없는 것**: 앱이 소유하는 다단계 워크플로 저장소(단계·승인 대기 상태를 앱 DB에 영속하고 재시작 후 이어가기). 현재 goal/workflow는 GJC 런타임이 소유하고 앱은 HUD만 읽는다(`session-progress`).
- **판단**: 자동화는 이미 충분하다. 앱 쪽 워크플로 저장소는 필요해질 때 만들면 되고, T3의 20초 로드 데드라인 같은 값은 피콕 규모에 과하다.

### 9. 권한/보안 — 있음, 폐기는 이미 처리됨

- **있는 것**
  - RPC별 필요 권한을 `Record<RemoteOperationName, RemotePermission>`로 강제한다(`shared/remote-protocol.ts:225`). 새 operation을 추가하면 타입이 선언을 요구한다 — T3의 "새 RPC 누락 시 타입 에러"와 같은 아이디어다.
  - 요청마다 권한 검사(`remoteOperationRequiresControl`), 보기 전용 기기는 조작 거부.
  - 기기 폐기 시 토큰이 즉시 해석 불가가 되고 열린 스트림도 닫힌다(`server.ts` 상단 규칙 2, `closeDeviceStreams`). **요청에서 특히 보라고 한 "세션 폐기 시 연결 종료"는 이미 되어 있다.**
  - 컨트롤러 dispose 누락을 막는 테스트가 인스턴스의 Map/Set을 전수 열거한다(`dispose-completeness.test.ts`).
- **없는 것**: DPoP(기기 증명키에 토큰 묶기), payload에 따른 추가 scope, 외부 MCP 클라이언트 subject 분리.
- **판단**: Tailscale tailnet 전용이고 bearer 토큰이 이미 loopback+tailnet 밖으로 나가지 않는다. DPoP는 원격을 tailnet 밖으로 열 때 다시 보면 된다. payload별 scope는 지금 operation 단위로 충분하다.

### 10. 서명 URL — 해당 없음

- 피콕은 미디어를 URL로 서명해 내보내지 않는다. artifact는 인증된 operation(`/api/sessions/:id/artifacts/:artifactId`)으로 ID 조회하고, workspace 파일은 `realpath`로 워크스페이스 안쪽인지 확인한 뒤 읽는다(`workspace-files.ts:157`, `gjc-sdk-file-preview.ts:15-26`).
- 정적 웹 루트는 `path.resolve` 포함 검사만 하고 symlink 해석은 하지 않는다(`remote/server.ts` `serveStatic`). 번들된 `dist/web`만 서빙하므로 위험은 낮지만, T3의 "canonical path + 열린 descriptor 고정"을 적용할 대상이 생긴다면 여기다.
- **판단**: T3의 서명 URL 계층을 가져올 이유가 없다. 현재 구조가 더 단순하고, 경로 race도 없다.

### 11. 관측/개인정보 — 없음

- 앱 자체 텔레메트리는 없다. `gjc-settings-text.ts`의 "익명 사용 통계"는 GJC 런타임 설정이며 기본 꺼짐이다.
- 기본 on 텔레메트리를 가져올 이유는 없다. 나중에 넣더라도 기본 꺼짐 + `DO_NOT_TRACK` 존중이 맞다.

### 12. 테스트 — 있음

- 공급자 프로토콜 replay: `electron/omp-rpc/fixtures/*.jsonl` (stream, chunk, resume, approval, ui form).
- 재접속·커서·폐기: `src/remote/client.test.ts`, `electron/remote/server.test.ts`.
- dispose 완전성: `electron/dispose-completeness.test.ts`.
- 성능: `electron/gjc-sdk-controller-performance.test.ts`.
- **없는 것**: T3의 "전송량 예산 통합 테스트"(프레임 크기·빈도 상한을 고정하는 게이트). 큰 프레임을 나누는 작업을 하면 같이 넣을 만하다.

---

## 우선순위 권고

### P1 — 작고 근거가 분명한 것

**P1-1. 연결 복구 미세 조정 (S, 반나절)**
- `client.ts:742`의 즉시 `attempt = 0`을 "스트림이 30초 이상 유지된 뒤"로 옮긴다.
- `resume()`은 스트림이 살아 있으면 probe만 하고 유지한다. 끊겼을 때만 새로 연다.
- 왜: flapping 호스트에서 1초 재시도 루프를 막고, foreground 복귀 때 불필요한 재연결을 없앤다.

**P1-2. 큰 transcript 프레임 분할 (S~M, 1~2일)**
- `transcript.synced`가 일정 크기를 넘으면 기존 `getTranscriptPage`로 나눠 보내거나, 프레임 상한 초과 시 페이지 요청을 유도한다.
- 왜: 한 프레임이 1MiB 큐를 넘으면 뒤 이벤트가 최대 30초 지연되고 클라이언트가 드롭될 수 있다. 이미 있는 페이지 API를 쓰면 새 구조가 필요 없다.
- 같이: 전송량 예산 테스트 1개(프레임 상한, 재접속 후 동일 상태).

**P1-3. 원격 제어 영수증 영속화 (S, 반나절~1일)**
- `operationLog`(현재 메모리 256건/10분)를 앱 재시작 후에도 읽히게 저장한다. 검색 SQLite와 분리된 작은 파일이나 테이블이면 충분하다.
- 왜: 응답을 못 받은 폰이 같은 `operationId`로 재시도할 때, 호스트 재시작 후 중복 실행되는 경로를 막는다. T3 outbox의 실용적인 부분만 가져오는 것이다.
- 한계: 실행과 영수증 저장 사이에 죽으면 여전히 중복 가능하다. 완전한 해결은 런타임 쪽 멱등성이 필요하고, 지금 GJC에는 그 계약이 없다.

### P2 — 제품 결정이 먼저인 것

**P2-1. Codex 채팅 어댑터 (L, 1~2주, 조건부)**
- Codex app-server RPC를 새 컨트롤러로 붙이고 `AgentEvent`/capability로 정규화한다. `herdr-core`의 Codex는 터미널로 유지해도 된다.
- 왜: 채팅·폰·검색에서 Codex만 빠져 있다. Codex를 그 화면들에서 볼 필요가 없다면 하지 않는 것이 맞다.

**P2-2. 공급자 전환 문맥 이전 (M~L, 1~2주)**
- 세션을 다른 공급자로 옮기는 기능과 예산 설계가 함께 필요하다. T3 기본값(16k 토큰/64KB)은 모델별 컨텍스트가 다른 피콕에 그대로 맞지 않는다.
- 왜: 대화를 끊지 않고 모델을 바꾸는 수요가 확인되면 가치가 크다. 지금은 기능 자체가 없어 이식할 지점이 없다.

**P2-3. 턴 체크포인트 복원 (M~L, 1~2주)**
- 턴 경계에 숨은 ref를 쓰고, 파일 복원과 대화 경계를 함께 다룬다. 먼저 "파일만 되돌리기"로 범위를 자를 수 있다.
- 왜: `turn-baselines`가 이미 턴 tree를 만든다. 저장 위치만 ref로 바꾸면 되고, 복원 UI가 새로 필요하다.

### 하지 말 것

- **전체 outbox/DB 트랜잭션 구조**: 단일 프로세스 데스크톱이고 실행은 런타임이 소유한다. P1-3 이상은 과하다.
- **DPoP**: tailnet 밖으로 원격을 열 때 다시 검토.
- **서명 URL 계층**: URL로 미디어를 내보내지 않는다.
- **기본 on 텔레메트리**: 앱에 텔레메트리가 없고, 넣더라도 기본 꺼짐이 맞다.
- **T3의 약점**: ACP 오류 문구 무제한 1초 재시도, `synchronous=NORMAL`, 체크포인트 요약 실패와 빈 목록 구분 불가, 수백 KB 비대 모듈. 이식하지 않는다.

---

## 희재 확인이 필요한 지점

1. **Codex를 채팅·폰·검색에서 봐야 하는가?** 필요하면 P2-1을 P1로 올린다. 터미널로 충분하면 문서에서 닫는다.
2. **공급자 전환(대화 이어서 다른 모델)을 제품 기능으로 넣을 것인가?** 넣는다면 예산 기본값과 "숨은 추론·도구 상태 제외" 정책을 피콕 모델 기준으로 다시 정해야 한다.
3. **턴 되돌리기의 범위**: 파일만인지, 에이전트 대화 상태까지인지. 후자는 런타임별 지원 차이가 커서 먼저 계약을 정해야 한다.
4. **원격 영수증 보관 위치와 기간**: 기존 검색 SQLite에 테이블을 더할지, 별도 JSON으로 둘지. 10분 TTL을 재시작 후에도 유지할지.

## 검토 한계

- 코드 읽기만 했다. 테스트·빌드·앱 실행은 하지 않았으므로, 위 동작은 소스와 기존 테스트의 의도 기준이다.
- T3 쪽은 전달받은 분석을 기준으로 했고 원본 저장소를 다시 대조하지 않았다.
- 소스·설정·배포는 변경하지 않았다. 이 문서 한 파일만 새로 만들었다.
