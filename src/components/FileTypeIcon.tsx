/// <reference types="vite/client" />

import { Icon } from "../icons";
import { getFileIconType } from "../utils/fileType";
import type { FileIconType } from "../utils/fileType";

import archiveSvg from "../assets/file-types/file-archive.svg?raw";
import audioSvg from "../assets/file-types/file-audio.svg?raw";
import canvasSvg from "../assets/file-types/file-canvas.svg?raw";
import chartSvg from "../assets/file-types/file-chart.svg?raw";
import codeSvg from "../assets/file-types/file-code.svg?raw";
import databaseSvg from "../assets/file-types/file-database.svg?raw";
import imageSvg from "../assets/file-types/file-image.svg?raw";
import jsonSvg from "../assets/file-types/file-json.svg?raw";
import lockSvg from "../assets/file-types/file-lock.svg?raw";
import markdownSvg from "../assets/file-types/file-markdown.svg?raw";
import pdfSvg from "../assets/file-types/file-pdf.svg?raw";
import richtextSvg from "../assets/file-types/file-richtext.svg?raw";
import spreadsheetSvg from "../assets/file-types/file-spreadsheet.svg?raw";
import svgSvg from "../assets/file-types/file-svg.svg?raw";
import textSvg from "../assets/file-types/file-text.svg?raw";
import videoSvg from "../assets/file-types/file-video.svg?raw";

const RAW_ICONS: Record<FileIconType, string> = {
  canvas: canvasSvg,
  chart: chartSvg,
  code: codeSvg,
  database: databaseSvg,
  image: imageSvg,
  json: jsonSvg,
  lock: lockSvg,
  markdown: markdownSvg,
  pdf: pdfSvg,
  richtext: richtextSvg,
  spreadsheet: spreadsheetSvg,
  svg: svgSvg,
  text: textSvg,
  video: videoSvg,
  archive: archiveSvg,
  audio: audioSvg,
};

function fitSvg(svg: string): string {
  return svg
    .replace('width="24"', 'width="100%"')
    .replace('height="24"', 'height="100%"');
}

const FILE_TYPE_SVGS = Object.fromEntries(
  (Object.keys(RAW_ICONS) as FileIconType[]).map((type) => [
    type,
    fitSvg(RAW_ICONS[type]),
  ]),
) as Record<FileIconType, string>;

export interface FileTypeIconProps {
  fileName: string;
  size?: number;
  className?: string;
}

export function FileTypeIcon({
  fileName,
  size = 24,
  className,
}: FileTypeIconProps) {
  const type = getFileIconType(fileName);

  return (
    <span
      aria-hidden="true"
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        flexShrink: 0,
        lineHeight: 0,
      }}
    >
      {type ? (
        <span
          style={{ display: "inline-flex", width: "100%", height: "100%" }}
          dangerouslySetInnerHTML={{ __html: FILE_TYPE_SVGS[type] }}
        />
      ) : (
        <Icon name="file" size={size} />
      )}
    </span>
  );
}

export default FileTypeIcon;
