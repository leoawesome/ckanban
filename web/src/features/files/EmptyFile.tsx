export function isEmptyFile(size: number | undefined, text: string | null | undefined) {
  return size === 0 || (text != null && !/\S/.test(text));
}

export function EmptyFile() {
  return <div className="file-none" role="status">
    <b>This file is empty</b>
    <span className="muted">It loaded fine, but there is nothing in it.</span>
  </div>;
}
