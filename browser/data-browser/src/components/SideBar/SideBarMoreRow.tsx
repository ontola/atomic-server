import { LuChevronDown } from 'react-icons/lu';
import { SideBarButton } from './SideBarItem';
import { SideBarMenuRowIcon, SideBarMenuRowLabel } from './SideBarMenuItem';

export function SideBarMoreRow({ onClick }: { onClick: () => void }) {
  return (
    <SideBarButton type='button' data-testid='sidebar-more' onClick={onClick}>
      <SideBarMenuRowIcon>
        <LuChevronDown />
      </SideBarMenuRowIcon>
      <SideBarMenuRowLabel>Show more</SideBarMenuRowLabel>
    </SideBarButton>
  );
}
