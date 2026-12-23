import { FileCodeIcon, FileIcon, FileImageIcon, FileTextIcon } from "../../components/icons";
import { BINARY, HTML, IMAGE } from "../../lib/share";

/** A file's icon by its kind, in the Outputs list and under a reply. */
export function fileIcon(name: string) {
  if (IMAGE.test(name) || /\.svg$/i.test(name)) return <FileImageIcon />;
  if (HTML.test(name)) return <FileCodeIcon />;
  if (/\.pdf$/i.test(name)) return <FileTextIcon />;
  if (BINARY.test(name)) return <FileIcon />;
  return <FileTextIcon />;
}
