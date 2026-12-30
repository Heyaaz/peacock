import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  FileCode2,
  Folder,
  Maximize2,
  RefreshCw,
  RotateCw,
  WrapText,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  RemoteFileContentResult,
  RemoteFileEntry,
  RemoteFileListResult,
} from "../../shared/mesh-ipc";
import { t } from "../i18n";
import { FilePaneDivider } from "./file-pane-divider";
import { DocumentImageContext, MarkdownDocument } from "./markdown-document";
import { OpenFileLinkContext, resolveLinkedFile } from "./markdown-link";
import { PanelListButton } from "./panel-launcher";
import { writeClipboard } from "./remote-access";

export interface FileViewerSource {
  rootLabel: string;
  listFiles(directory: string): Promise<FileListing>;
  readFile(filePath: string): Promise<RemoteFileContentResult>;
}

type FileListing = RemoteFileListResult & { truncated?: boolean };

export interface FileViewerPaneProps {
  machineId?: string;
  machineLabel?: string;
  initialDirectory?: string;
  initialFilePath?: string;
  connectionLost?: boolean;
  onClose: () => void;
  onBack?: () => void;
  source?: FileViewerSource;
}

type MarkdownViewMode = "source" | "split" | "preview";

export function FileViewerPane({
  machineId,
  machineLabel,
  initialDirectory,
  initialFilePath,
  connectionLost = false,
  onClose,
  onBack,
  source,
}: FileViewerPaneProps) {
  const bridge = window.agentControlDesktop?.mesh;
  const [listing, setListing] = useState<FileListing | null>(null);
  const [selectedFile, setSelectedFile] = useState<RemoteFileContentResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [mdMode, setMdMode] = useState<MarkdownViewMode>("preview");
  const [imageZoom, setImageZoom] = useState(1);
  const [imageRotate, setImageRotate] = useState(0);

  const loadDirectory = useCallback(
    async (dir?: string) => {
      const list = source
        ? () => source.listFiles(dir ?? "")
        : bridge
          ? () =>
              bridge.listFiles({
                ...(machineId ? { machineId } : {}),
                ...(dir ? { directory: dir } : {}),
              })
          : undefined;
      if (!list) return;
      setLoading(true);
      setError("");
      try {
        const res = await list();
        setListing(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [bridge, machineId, source],
  );

  const read = useMemo(
    () =>
      source
        ? (filePath: string) => source.readFile(filePath)
        : bridge
          ? (filePath: string) => bridge.readFile({ ...(machineId ? { machineId } : {}), filePath })
          : undefined,
    [bridge, machineId, source],
  );

  const loadFile = useCallback(
    async (filePath: string) => {
      if (!read) return;
      setLoading(true);
      setError("");
      try {
        const content = await read(filePath);
        setSelectedFile(content);
        setImageZoom(1);
        setImageRotate(0);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [read],
  );

  const selectedPath = selectedFile?.path;
  const treeRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (selectedPath === undefined) return;
    treeRef.current?.querySelector(".file-pane__row.is-active")?.scrollIntoView({ block: "nearest" });
  }, [selectedPath]);
  const openLinkedFile = useMemo(
    () =>
      selectedPath === undefined
        ? null
        : (path: string): void => {
            void loadFile(resolveLinkedFile(path, selectedPath.replace(/[^\\/]*$/u, "")));
          },
    [loadFile, selectedPath],
  );

  const loadDocumentImage = useMemo(
    () =>
      selectedPath === undefined || !read
        ? null
        : async (path: string): Promise<string> => {
            const image = await read(resolveLinkedFile(path, selectedPath.replace(/[^\\/]*$/u, "")));
            if (image.kind !== "image" || !image.dataUrl) throw new Error("Not an image");
            return image.dataUrl;
          },
    [read, selectedPath],
  );

  useEffect(() => {
    void loadDirectory(source ? undefined : initialDirectory);
  }, [loadDirectory, initialDirectory, source]);

  useEffect(() => {
    if (initialFilePath) {
      void loadFile(initialFilePath);
    }
  }, [initialFilePath, loadFile]);

  const waitedRef = useRef(false);
  useEffect(() => {
    if (connectionLost) {
      waitedRef.current = true;
      return;
    }
    if (!waitedRef.current) return;
    waitedRef.current = false;
    if (error || !listing) void loadDirectory(listing?.directory ?? initialDirectory);
  }, [connectionLost, error, listing, loadDirectory, initialDirectory]);

  const openEntry = async (entry: RemoteFileEntry): Promise<void> => {
    if (entry.kind === "directory") {
      await loadDirectory(entry.path);
      return;
    }
    await loadFile(entry.path);
  };

  const goParent = (): void => {
    if (!listing) return;
    if (source) {
      if (!listing.directory) return;
      const cut = listing.directory.lastIndexOf("/");
      void loadDirectory(cut < 0 ? "" : listing.directory.slice(0, cut));
      return;
    }
    const sep = listing.platform === "win32" ? "\\" : "/";
    const cleaned = listing.directory.replace(/[\\/]+$/u, "");
    const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
    if (idx <= 0) return;
    const parent = cleaned.slice(0, idx) || sep;
    void loadDirectory(parent);
  };

  const handleCopy = async (): Promise<void> => {
    if (!selectedFile?.text) return;
    try {
      await writeClipboard(selectedFile.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
    }
  };

  const shownDirectory =
    listing && source
      ? listing.directory
        ? `${source.rootLabel}/${listing.directory}`
        : source.rootLabel
      : listing?.directory;

  const numberedLines =
    selectedFile?.text && (selectedFile.kind === "text" || selectedFile.kind === "markdown")
      ? selectedFile.text.split("\n")
      : null;

  return (
    <aside className="side-tool-pane side-tool-pane--files" aria-label="파일 뷰어">
      <header className="side-tool-pane__head">
        <div className="file-pane__title">
          <strong>{machineLabel ? `${machineLabel} · 파일` : "파일 탐색기"}</strong>
          {listing && (
            <small title={shownDirectory} className="file-pane__path">
              {shownDirectory}
            </small>
          )}
        </div>
        <div className="browser-pane__actions">
          <button
            type="button"
            className="icon-button"
            title="상위 폴더"
            aria-label="상위 폴더"
            disabled={!listing || loading || (source !== undefined && !listing.directory)}
            onClick={goParent}
          >
            <ArrowUp size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="새로고침"
            aria-label="새로고침"
            disabled={loading}
            onClick={() => void loadDirectory(listing?.directory)}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
          </button>
          {onBack && <PanelListButton onClick={onBack} />}
          <button
            type="button"
            className="icon-button"
            title="파일 뷰어 닫기"
            aria-label="파일 뷰어 닫기"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {error && !connectionLost && <div className="browser-pane__error">{error}</div>}

      <div className={`file-pane__body${selectedFile ? " file-pane__body--split" : ""}`}>
        <div ref={treeRef} className="file-pane__tree" role="tree" aria-label="파일 목록">
          {listing?.entries.map((entry) => (
            <button
              type="button"
              key={entry.path}
              className={`file-pane__row ${selectedFile?.path === entry.path ? "is-active" : ""}`}
              onClick={() => void openEntry(entry)}
            >
              {entry.kind === "directory" ? (
                <Folder size={14} aria-hidden="true" />
              ) : (
                <FileCode2 size={14} aria-hidden="true" />
              )}
              <span className="file-pane__name">{entry.name}</span>
              {entry.gitStatus && (
                <span className="file-pane__git-badge">{entry.gitStatus}</span>
              )}
            </button>
          ))}
          {!loading && listing && listing.entries.length === 0 && (
            <p className="settings-empty">폴더가 비어 있습니다.</p>
          )}
          {listing?.truncated && (
            <p className="settings-empty">{t("항목이 많아 앞부분만 보여 줍니다.")}</p>
          )}
        </div>

        {selectedFile && <FilePaneDivider />}
        {selectedFile && (
          <div className="file-pane__viewer">
            <div className="file-pane__viewer-bar">
              <span title={selectedFile.path}>{selectedFile.name}</span>
              <div className="browser-pane__actions">
                {selectedFile.kind === "markdown" && (
                  <div className="file-pane__md-tabs" role="group" aria-label="Markdown 표시 모드">
                    {(["source", "split", "preview"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`file-pane__pill ${mdMode === mode ? "is-active" : ""}`}
                        onClick={() => setMdMode(mode)}
                      >
                        {mode === "source" ? "Source" : mode === "split" ? "Split" : "Preview"}
                      </button>
                    ))}
                  </div>
                )}
                {selectedFile.kind === "image" && (
                  <>
                    <button
                      type="button"
                      className="icon-button"
                      title="축소"
                      onClick={() => setImageZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
                    >
                      <ZoomOut size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="원래 크기"
                      onClick={() => {
                        setImageZoom(1);
                        setImageRotate(0);
                      }}
                    >
                      <Maximize2 size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="확대"
                      onClick={() => setImageZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                    >
                      <ZoomIn size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="90도 회전"
                      onClick={() => setImageRotate((deg) => (deg + 90) % 360)}
                    >
                      <RotateCw size={14} />
                    </button>
                  </>
                )}
                {(selectedFile.kind === "text" || selectedFile.kind === "markdown") && (
                  <>
                    <button
                      type="button"
                      className={`icon-button ${wrap ? "is-active" : ""}`}
                      title="자동 줄바꿈"
                      onClick={() => setWrap((w) => !w)}
                    >
                      <WrapText size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="내용 복사"
                      onClick={() => void handleCopy()}
                    >
                      {copied ? <Check size={14} /> : <Copy size={14} />}
                    </button>
                  </>
                )}
              </div>
            </div>

            {selectedFile.kind === "image" && selectedFile.dataUrl && (
              <div className="file-pane__media">
                <img
                  src={selectedFile.dataUrl}
                  alt={selectedFile.name}
                  style={{
                    transform: `scale(${imageZoom}) rotate(${imageRotate}deg)`,
                    transition: "transform 120ms ease",
                  }}
                />
              </div>
            )}

            {selectedFile.kind === "pdf" && selectedFile.dataUrl && (
              <object
                data={selectedFile.dataUrl}
                type="application/pdf"
                className="file-pane__pdf"
                aria-label={selectedFile.name}
              />
            )}

            {selectedFile.kind === "binary" && (
              <p className="settings-empty">
                바이너리 파일은 미리보기를 지원하지 않습니다 ({selectedFile.size.toLocaleString()} bytes).
              </p>
            )}

            {selectedFile.kind === "markdown" && (
              <div className={`file-pane__md-layout file-pane__md-layout--${mdMode}`}>
                {(mdMode === "source" || mdMode === "split") && (
                  <pre className={`file-pane__code ${wrap ? "is-wrapped" : ""}`}>
                    <code>{selectedFile.text ?? ""}</code>
                  </pre>
                )}
                {(mdMode === "preview" || mdMode === "split") && (
                  <div className="file-pane__md-preview">
                    <OpenFileLinkContext.Provider value={openLinkedFile}>
                      <DocumentImageContext.Provider value={loadDocumentImage}>
                        <MarkdownDocument key={selectedFile.path} text={selectedFile.text ?? ""} />
                      </DocumentImageContext.Provider>
                    </OpenFileLinkContext.Provider>
                  </div>
                )}
              </div>
            )}

            {selectedFile.kind === "text" && numberedLines && (
              <pre className={`file-pane__code file-pane__code--numbered ${wrap ? "is-wrapped" : ""}`}>
                <code>
                  {numberedLines.map((line, idx) => (
                    <span className="file-pane__line" key={idx}>
                      <span className="file-pane__lineno">{idx + 1}</span>
                      <span>{line}{"\n"}</span>
                    </span>
                  ))}
                </code>
              </pre>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
