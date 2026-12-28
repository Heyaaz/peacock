import type { DelegationBoard } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import { remoteDelegationSignature, type RemoteDelegationSnapshot } from "../../shared/remote-delegation";

export class RemoteDelegations implements DelegationBoard {
  private records: DelegationRecord[] = [];
  private wakeOff = new Set<string>();
  private signature = remoteDelegationSignature({ records: [], autoWakeOff: [] });
  private version = 0;
  private readonly listeners = new Set<(records: DelegationRecord[]) => void>();
  private readonly save: (conductorSessionId: string, enabled: boolean) => Promise<void>;

  constructor(save: (conductorSessionId: string, enabled: boolean) => Promise<void>) {
    this.save = save;
  }

  get revision(): number {
    return this.version;
  }

  list(): DelegationRecord[] {
    return this.records;
  }

  onChanged(listener: (records: DelegationRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  autoWake(conductorSessionId: string): boolean {
    return !this.wakeOff.has(conductorSessionId);
  }

  async setAutoWake(conductorSessionId: string, enabled: boolean): Promise<void> {
    await this.save(conductorSessionId, enabled);
    const off = new Set(this.wakeOff);
    if (enabled) off.delete(conductorSessionId);
    else off.add(conductorSessionId);
    this.apply({ records: this.records, autoWakeOff: [...off].sort() });
  }

  apply(snapshot: RemoteDelegationSnapshot): void {
    this.version += 1;
    const signature = remoteDelegationSignature(snapshot);
    if (signature === this.signature) return;
    this.signature = signature;
    this.records = snapshot.records;
    this.wakeOff = new Set(snapshot.autoWakeOff);
    for (const listener of [...this.listeners]) listener(this.records);
  }

  clear(): void {
    this.apply({ records: [], autoWakeOff: [] });
  }
}
