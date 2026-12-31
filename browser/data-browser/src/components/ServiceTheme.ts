import { styled } from 'styled-components';
import { themeVars } from '@tomic/ui/globalStyles';
import '@tomic/service-ui/styles.css';

/** The app's theme as the variables the shared sign-in styles read, so the
 * account options and the app's own unlock form look like one card. */
export const ServiceTheme = styled.div`
  ${themeVars}
`;
