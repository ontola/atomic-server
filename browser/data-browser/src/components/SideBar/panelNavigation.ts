import { paths } from '../../routes/paths';
import { Panel } from './usePanelList';

export const panelPaths = {
  [Panel.Tasks]: paths.myTasks,
  [Panel.Notifications]: paths.notifications,
  [Panel.Messages]: paths.messages,
  [Panel.AIChats]: paths.aiChats,
  [Panel.Favorites]: paths.favorites,
  [Panel.SharedWithMe]: paths.sharedWithMe,
  [Panel.Ontologies]: paths.ontologies,
  [Panel.Apps]: paths.apps,
};
