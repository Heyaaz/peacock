import type {
  GjcDesktopBridge,
  SettingsDesktopBridge,
  ManagementDesktopBridge,
} from "../shared/agent-contract";
import type { RemoteDesktopBridge } from "../shared/remote-protocol";
import type { ProductivityDesktopBridge } from "../shared/productivity-ipc";
import type { AutomationDesktopBridge } from "../shared/automation-ipc";
import type { WatchDesktopBridge } from "../shared/watch-ipc";
import type { RepoDesktopBridge } from "../shared/repo-ipc";
import type { ParallelDesktopBridge } from "../shared/parallel-ipc";
import type { TerminalDesktopBridge } from "../shared/terminal-ipc";
import type { SessionShortcut } from "../shared/settings-ipc";
import type { QuickInputDesktopBridge } from "../shared/quick-input";
import type { OnboardingDesktopBridge } from "../shared/onboarding";
import type { OmpAccountsDesktopBridge } from "../shared/omp-accounts";
import type { ModelUsageDesktopBridge } from "../shared/model-usage";
import type { BrowserPaneDesktopBridge, MeshDesktopBridge } from "../shared/mesh-ipc";

declare global {
  interface AgentControlDesktopBridge {
    readonly platform: NodeJS.Platform;
    readonly versions: {
      readonly chrome: string;
      readonly electron: string;
    };
    readonly gjc: GjcDesktopBridge;
    readonly settings: SettingsDesktopBridge;
    readonly management: ManagementDesktopBridge;
    readonly remote: RemoteDesktopBridge;
    readonly productivity: ProductivityDesktopBridge;
    readonly automations: AutomationDesktopBridge;
    /** Pull request watches (#256); absent from an older main. */
    readonly watch?: WatchDesktopBridge;
    readonly repo: RepoDesktopBridge;
    readonly parallel: ParallelDesktopBridge;
    readonly terminal: TerminalDesktopBridge;
    readonly quickInput: QuickInputDesktopBridge;
    /** Absent from an older main or a window without first-run setup. */
    readonly onboarding?: OnboardingDesktopBridge;
    /** omp's sign-in for the settings; absent from an older main. */
    readonly ompAccounts?: OmpAccountsDesktopBridge;
    /** What each subscription has left, read from local traces. */
    readonly usage?: ModelUsageDesktopBridge;
    /** Doriterm-compatible E2EE multi-machine mesh & host uplink bridge. */
    readonly mesh?: MeshDesktopBridge;
    /** Embedded Chromium WebContentsView browser pane bridge. */
    readonly browserPane?: BrowserPaneDesktopBridge;
    onCycleEffort(listener: () => void): () => void;
    onAbortRun(listener: () => void): () => void;
    onSessionShortcut(
      listener: (shortcut: SessionShortcut) => void,
    ): () => void;
  }

  interface Window {
    readonly agentControlDesktop?: AgentControlDesktopBridge;
  }
}

export {};
