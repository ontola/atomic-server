import {
  LuBlocks,
  LuBell,
  LuListChecks,
  LuMessagesSquare,
  LuNetwork,
  LuSparkles,
  LuStar,
  LuUsersRound,
} from 'react-icons/lu';
import { Panel } from './usePanelList';

export const panelIcons = {
  [Panel.Tasks]: LuListChecks,
  [Panel.Notifications]: LuBell,
  [Panel.Messages]: LuMessagesSquare,
  [Panel.AIChats]: LuSparkles,
  [Panel.Favorites]: LuStar,
  [Panel.SharedWithMe]: LuUsersRound,
  [Panel.Ontologies]: LuNetwork,
  [Panel.Apps]: LuBlocks,
};
