import {
  ai,
  canvas,
  collections,
  commits,
  core,
  dataBrowser,
  Datatype,
  forms,
  server,
  websiteSchema,
} from '@tomic/react';
import { IconType } from 'react-icons';
import {
  FaArrowUpRightFromSquare,
  FaCalendar,
  FaClock,
  FaCode,
  FaFont,
  FaHashtag,
  FaLanguage,
  FaLink,
  FaListUl,
  FaMarkdown,
  FaRegSquareCheck,
} from 'react-icons/fa6';
import {
  LuAtom,
  LuBox,
  LuChartLine,
  LuClipboardList,
  LuClock,
  LuFile,
  LuFileInput,
  LuFileText,
  LuFolder,
  LuGlobe,
  LuHardDrive,
  LuHash,
  LuLayoutGrid,
  LuList,
  LuMessageSquare,
  LuPaintbrush,
  LuPlug,
  LuPuzzle,
  LuShapes,
  LuShare2,
  LuSparkles,
  LuTable,
  LuTag,
  LuVideo,
} from 'react-icons/lu';

const iconMap = new Map<string, IconType>([
  [dataBrowser.classes.folder, LuFolder],
  [dataBrowser.classes.chatroom, LuMessageSquare],
  [dataBrowser.classes.document, LuFileText],
  [dataBrowser.classes.documentV2, LuFileText],
  [dataBrowser.classes.meeting, LuVideo],
  [server.classes.file, LuFile],
  [server.classes.drive, LuHardDrive],
  [server.classes.plugin, LuPuzzle],
  [server.classes.installation, LuPuzzle],
  [commits.classes.commit, LuClock],
  [dataBrowser.classes.importer, LuFileInput],
  [server.classes.invite, LuShare2],
  [collections.classes.collection, LuList],
  [core.classes.class, LuBox],
  [dataBrowser.classes.table, LuTable],
  [dataBrowser.classes.dashboard, LuChartLine],
  [core.classes.property, LuHash],
  [core.classes.ontology, LuShapes],
  [dataBrowser.classes.tag, LuTag],
  [ai.classes.aiChat, LuSparkles],
  [canvas.classes.canvas, LuPaintbrush],
  [forms.classes.form, LuClipboardList],
  [websiteSchema.classes.project, LuGlobe],
]);

/**
 * Classes created per drive from a schema (no fixed subject) are matched by
 * their shortname instead.
 */
const classShortnameIconMap = new Map<string, IconType>([
  ['plugin-script', LuPlug],
  // Websites made before website/v1 have a per-drive class.
  ['website-project', LuGlobe],
  // The launcher grid rather than the puzzle piece a new app gets as its
  // placeholder emoji: that one already belongs to plugins and installations
  // here, and an app sits next to both in the sidebar.
  ['app', LuLayoutGrid],
]);

export function getIconForClass(
  classSubject: string | undefined,
  fallback: IconType = LuAtom,
  classShortname?: string,
): IconType {
  return (
    (classSubject ? iconMap.get(classSubject) : undefined) ??
    (classShortname ? classShortnameIconMap.get(classShortname) : undefined) ??
    fallback
  );
}

export const dataTypeIconMap = new Map<string, IconType>([
  [Datatype.STRING, FaFont],
  [Datatype.SLUG, FaFont],
  [Datatype.MARKDOWN, FaMarkdown],
  [Datatype.ATOMIC_URL, FaArrowUpRightFromSquare],
  [Datatype.INTEGER, FaHashtag],
  [Datatype.FLOAT, FaHashtag],
  [Datatype.RESOURCEARRAY, FaListUl],
  [Datatype.BOOLEAN, FaRegSquareCheck],
  [Datatype.DATE, FaCalendar],
  [Datatype.TIMESTAMP, FaClock],
  [Datatype.URI, FaLink],
  [Datatype.JSON, FaCode],
  [Datatype.LOCALIZEDTEXT, FaLanguage],
]);
