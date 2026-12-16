import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import { LazyViewBoundary } from "./lazy-boundary";

const ProjectListLazy = lazy(() =>
  import("./project-list").then((mod) => ({ default: mod.ProjectList })),
);
const RepoViewLazy = lazy(() =>
  import("./repo-view").then((mod) => ({ default: mod.RepoView })),
);
const InboxViewLazy = lazy(() =>
  import("./inbox-view").then((mod) => ({ default: mod.InboxView })),
);
const ParallelViewLazy = lazy(() =>
  import("./parallel-view").then((mod) => ({ default: mod.ParallelView })),
);
const SettingsDialogLazy = lazy(() =>
  import("./settings").then((mod) => ({ default: mod.SettingsDialog })),
);
const BrowserPaneLazy = lazy(() =>
  import("./browser-pane").then((mod) => ({ default: mod.BrowserPane })),
);
const FileViewerPaneLazy = lazy(() =>
  import("./file-viewer-pane").then((mod) => ({ default: mod.FileViewerPane })),
);
const OmpModelsDialogLazy = lazy(() =>
  import("./omp-models-dialog").then((mod) => ({ default: mod.OmpModelsDialog })),
);
const RemoteTerminalPaneLazy = lazy(() =>
  import("./remote-terminal-pane").then((mod) => ({ default: mod.RemoteTerminalPane })),
);
const OnboardingViewLazy = lazy(() =>
  import("./onboarding-view").then((mod) => ({ default: mod.OnboardingView })),
);
const HandoffDialogLazy = lazy(() =>
  import("./handoff-dialog").then((mod) => ({ default: mod.HandoffDialog })),
);
const PhoneSettingsSheetLazy = lazy(() =>
  import("./phone-settings-sheet").then((mod) => ({ default: mod.PhoneSettingsSheet })),
);

function whenMounted(children: ReactNode) {
  return (
    <LazyViewBoundary>
      <Suspense fallback={null}>{children}</Suspense>
    </LazyViewBoundary>
  );
}

export function DeferredProjectList(
  props: ComponentProps<typeof import("./project-list").ProjectList>,
) {
  return whenMounted(<ProjectListLazy {...props} />);
}

export function DeferredRepoView(
  props: ComponentProps<typeof import("./repo-view").RepoView>,
) {
  return whenMounted(<RepoViewLazy {...props} />);
}

export function DeferredInboxView(
  props: ComponentProps<typeof import("./inbox-view").InboxView>,
) {
  return whenMounted(<InboxViewLazy {...props} />);
}

export function DeferredParallelView(
  props: ComponentProps<typeof import("./parallel-view").ParallelView>,
) {
  return whenMounted(<ParallelViewLazy {...props} />);
}

export function DeferredSettingsDialog(
  props: ComponentProps<typeof import("./settings").SettingsDialog>,
) {
  return whenMounted(<SettingsDialogLazy {...props} />);
}

export function DeferredBrowserPane(
  props: ComponentProps<typeof import("./browser-pane").BrowserPane>,
) {
  return whenMounted(<BrowserPaneLazy {...props} />);
}

export function DeferredFileViewerPane(
  props: ComponentProps<typeof import("./file-viewer-pane").FileViewerPane>,
) {
  return whenMounted(<FileViewerPaneLazy {...props} />);
}

export function DeferredRemoteTerminalPane(
  props: ComponentProps<typeof import("./remote-terminal-pane").RemoteTerminalPane>,
) {
  return whenMounted(<RemoteTerminalPaneLazy {...props} />);
}

export function DeferredOmpModelsDialog(
  props: ComponentProps<typeof import("./omp-models-dialog").OmpModelsDialog>,
) {
  return whenMounted(<OmpModelsDialogLazy {...props} />);
}

export function DeferredOnboardingView(
  props: ComponentProps<typeof import("./onboarding-view").OnboardingView>,
) {
  return whenMounted(<OnboardingViewLazy {...props} />);
}

export function DeferredHandoffDialog(
  props: ComponentProps<typeof import("./handoff-dialog").HandoffDialog>,
) {
  return whenMounted(<HandoffDialogLazy {...props} />);
}

export function DeferredPhoneSettingsSheet(
  props: ComponentProps<typeof import("./phone-settings-sheet").PhoneSettingsSheet>,
) {
  return whenMounted(<PhoneSettingsSheetLazy {...props} />);
}
