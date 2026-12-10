import { FileText, X } from "lucide-react";
import type { FileAttachment } from "../../shared/agent-contract";
import type { ImageAttachment } from "../backend/types";
import { pastedTextPreview, pastedTextStats } from "../composer-paste";
import type { PastedText } from "../composer-paste";
import { locale, t } from "../i18n";

interface ComposerAttachmentsProps {
  images: ImageAttachment[];
  files: FileAttachment[];
  /** Long pastes held beside the typed text; pressing one puts it back in the box. */
  pastes?: readonly PastedText[];
  onRemoveImage: (image: ImageAttachment) => void;
  onRemoveFile: (file: FileAttachment) => void;
  onEditPaste?: (paste: PastedText) => void;
  onRemovePaste?: (paste: PastedText) => void;
}

/** "붙여넣은 텍스트", numbered from the second so one paste reads plainly. */
export function pastedTextLabel(index: number): string {
  return index === 0 ? t("붙여넣은 텍스트") : t`붙여넣은 텍스트 ${index + 1}`;
}

export function ComposerAttachments({
  images,
  files,
  pastes = [],
  onRemoveImage,
  onRemoveFile,
  onEditPaste,
  onRemovePaste,
}: ComposerAttachmentsProps) {
  return (
    <>
      {images.length > 0 && (
        <div className="composer-images">
          {images.map((image) => (
            <span key={image.id}>
              <img
                src={`data:${image.mimeType};base64,${image.data}`}
                alt={image.name}
              />
              <button
                type="button"
                aria-label={`Remove ${image.name}`}
                onClick={() => onRemoveImage(image)}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="composer-files">
          {files.map((file) => (
            <span className="attachment-chip" key={file.id}>
              <span title={file.label}>{file.label ?? file.name}</span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                onClick={() => onRemoveFile(file)}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {pastes.length > 0 && (
        <div className="composer-pastes">
          {pastes.map((paste, index) => {
            const label = pastedTextLabel(index);
            const { lines, characters } = pastedTextStats(paste.text);
            return (
              <span className="paste-tile" key={paste.id}>
                <button
                  type="button"
                  className="paste-tile-open"
                  aria-label={t`${label} 입력창으로 되돌리기`}
                  title={pastedTextPreview(paste.text)}
                  onClick={() => onEditPaste?.(paste)}
                >
                  <FileText size={15} aria-hidden="true" />
                  <span className="paste-tile-text">
                    <span className="paste-tile-label">{label}</span>
                    <small>
                      {t`${lines.toLocaleString(locale())}줄 · ${characters.toLocaleString(locale())}자`}
                    </small>
                  </span>
                </button>
                <button
                  type="button"
                  className="paste-tile-remove"
                  aria-label={t`${label} 삭제`}
                  onClick={() => onRemovePaste?.(paste)}
                >
                  <X size={12} />
                </button>
              </span>
            );
          })}
        </div>
      )}
    </>
  );
}
