import type { MessageInput, PermissionOption, ToolDecision, ToolDecisionOrigin } from "../../shared/agent-contract";
import { permissionOptionLabel } from "../../shared/permission-options";
import { nativeDiscardAttachments } from "./native-bridge";

export const OPERATION_CANCELLED = "Operation cancelled";

export const OMP_REMOVAL_DETAIL =
  "목록에서 지우고 이 세션의 omp를 종료합니다. omp의 세션 파일은 omp 기록에 남아 터미널에서 이어 갈 수 있습니다.";

export const ANTIGRAVITY_REMOVAL_DETAIL =
  "목록에서 지우고 이 세션의 Antigravity를 종료합니다. 대화는 Antigravity 기록에 남아 CLI에서 이어 갈 수 있습니다.";

export const GJC_REMOVAL_DETAIL =
  "목록에서 지우고 이 세션의 GJC를 종료합니다. 대화는 GJC 기록에 남아 터미널에서 이어 갈 수 있습니다.";

export const END_WORKFLOW_DETAIL = "진행 상태가 지워지고, 진행 중인 응답이 있으면 함께 중지됩니다.";

export function endWorkflowMessage(skill: string): string {
  return `${skill} 워크플로를 끝낼까요?`;
}

export type DestructiveSlashAction = "session-delete" | "compact" | "goal-complete" | "goal-drop";

export function destructiveSlashAction(
  input: Pick<MessageInput, "text" | "images" | "files">,
): DestructiveSlashAction | undefined {
  if (input.images?.length || input.files?.length) return undefined;
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/iu.exec(input.text.trim());
  if (!match?.[1]) return undefined;
  const name = match[1].toLowerCase();
  const args = match[2]?.trim() ?? "";
  if (name === "session" && args === "delete") return "session-delete";
  if (name === "compact" && !args) return "compact";
  if (name !== "goal") return undefined;
  const verb = args.split(/\s+/u)[0]?.toLowerCase();
  if (verb === "complete") return "goal-complete";
  if (verb === "drop") return "goal-drop";
  return undefined;
}

export function destructiveSlashMessage(action: DestructiveSlashAction): string {
  switch (action) {
    case "session-delete":
      return "세션을 삭제할까요?";
    case "compact":
      return "이 세션을 압축할까요? 대화 기록이 다시 작성됩니다.";
    case "goal-complete":
      return "이 목표를 완료로 표시할까요?";
    case "goal-drop":
      return "이 목표를 삭제할까요?";
  }
}

export function pushesToUpstream(branch: string, upstream: string | undefined): boolean {
  if (!branch || !upstream) return false;
  return upstream.slice(upstream.indexOf("/") + 1) === branch;
}

export function pushDestination(git: { branch: string; upstream?: string }): {
  destination: string;
  firstPush: boolean;
} {
  if (git.upstream && pushesToUpstream(git.branch, git.upstream))
    return { destination: git.upstream, firstPush: false };
  return { destination: `origin/${git.branch}`, firstPush: true };
}

export function allowsOnce(option: Pick<PermissionOption, "kind"> | undefined, decision: ToolDecision): boolean {
  return option?.kind === "allow_once" && decision.rule === undefined;
}

export function toolAllowConfirmation(
  option: PermissionOption,
  decision: ToolDecision,
  toolName: string,
  origin?: ToolDecisionOrigin,
): { requiresConfirmation: boolean; detail: string } {
  const allows = option.kind.startsWith("allow");
  const label = permissionOptionLabel(option);
  const note =
    decision.rule && allows
      ? `"${decision.rule.prefix}"로 시작하는 명령은 이 프로젝트에서 앞으로 묻지 않고 허용합니다.`
      : option.kind === "allow_session" && !option.grant
        ? `이 세션에서 ${toolName}는 다시 묻지 않습니다.`
        : undefined;
  return { requiresConfirmation: allows && !(origin === "remote" && allowsOnce(option, decision)), detail: note ? `${label}\n${note}` : label };
}

export const MAX_IMAGES_PER_MESSAGE = 6;
export const MAX_FILES_PER_MESSAGE = 5;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

function imageBytes(data: string): number {
  return Math.ceil((data.length * 3) / 4);
}

export function validateMessageAttachments(input: Pick<MessageInput, "images" | "files">): void {
  if (input.images.length > MAX_IMAGES_PER_MESSAGE) throw new Error("Attach at most 6 images per message");
  if (input.files.length > MAX_FILES_PER_MESSAGE) throw new Error("Attach at most 5 files per message");
  for (const file of input.files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("Invalid file attachment");
  }
  const total =
    input.files.reduce((sum, file) => sum + file.size, 0) +
    input.images.reduce((sum, image) => sum + imageBytes(image.data ?? ""), 0);
  if (input.files.some((file) => file.size > MAX_FILE_BYTES) || total > MAX_ATTACHMENT_BYTES)
    throw new Error("Attachment size limit exceeded");
}

export function checkAttachmentFiles(files: readonly { size: number }[]): void {
  if (files.length > MAX_FILES_PER_MESSAGE) throw new Error("Attach at most 5 files per message");
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (files.some((file) => file.size > MAX_FILE_BYTES) || total > MAX_ATTACHMENT_BYTES)
    throw new Error("Attachment size limit exceeded");
}

export function checkAttachmentImages(images: readonly { size: number }[]): void {
  if (images.length > MAX_IMAGES_PER_MESSAGE) throw new Error("Attach at most 6 images per message");
  const total = images.reduce((sum, image) => sum + image.size, 0);
  if (total > MAX_ATTACHMENT_BYTES) throw new Error("Attachment size limit exceeded");
}

export class NativeAttachmentLedger {
  private readonly paths = new Map<string, string>();
  private readonly discardFiles: (paths: readonly string[]) => Promise<unknown>;

  constructor(discardFiles: (paths: readonly string[]) => Promise<unknown> = (paths) => nativeDiscardAttachments(paths)) {
    this.discardFiles = discardFiles;
  }

  track(token: string, nativePath: string): void {
    this.paths.set(token, nativePath);
  }

  forget(tokens: readonly string[]): void {
    for (const token of tokens) this.paths.delete(token);
  }

  async discard(tokens: readonly string[]): Promise<void> {
    const paths = tokens.flatMap((token) => {
      const path = this.paths.get(token);
      return path ? [path] : [];
    });
    this.forget(tokens);
    if (paths.length > 0) await this.discardFiles(paths);
  }
}
