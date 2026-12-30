const STORED_ATTACHMENT_PREFIX = /^\d{16,}-[0-9a-f]{24}-/u;

export interface LocalFile {
  path: string;
  originalPath?: string;
}

export function localFilesBlock(files: readonly LocalFile[]): string {
  const lines = files.map(({ path, originalPath }) =>
    originalPath && originalPath !== path
      ? `- ${JSON.stringify(originalPath)}\n  Saved copy: ${JSON.stringify(path)}`
      : `- ${JSON.stringify(path)}`,
  );
  if (files.some(({ path, originalPath }) => originalPath && originalPath !== path))
    lines.push("Read the saved copy if the original is missing. When asked to change a file, edit the original.");
  return `<local-files>\n${lines.join("\n")}\n</local-files>`;
}

export function attachmentDisplayName(path: string): string {
  const name = path.split(/[\\/]/u).at(-1) ?? path;
  return name.replace(STORED_ATTACHMENT_PREFIX, "") || name;
}
