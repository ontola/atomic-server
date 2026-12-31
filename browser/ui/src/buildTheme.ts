import {
  complement,
  darken,
  lighten,
  setLightness,
  setSaturation,
} from 'polished';
import { animationDuration } from './themeTokens.js';

/**
 * Adjust the z-index order here. Watch out: do not use in styled-components,
 * prefer to use `theme.zIndex`
 */
export const zIndex = {
  sidebar: 10,
  searchOverlay: 9,
  dialog: 100,
  dropdown: 200,
  networkIndicator: 300,
  toast: 400,
};

/** Taller on touch screens (see GlobalStyle) so the bar's buttons are easy to hit. */
const breadCrumbBarHeight = 'var(--breadcrumb-bar-height, 2.2rem)';
const floatingSearchBarPadding = '4.2rem';

function size(index = 3): string {
  const sizes = [
    size.raw(0.25),
    size.raw(0.5),
    size.raw(1),
    size.raw(1.25),
    size.raw(1.5),
    size.raw(1.75),
    size.raw(2),
    size.raw(3),
    size.raw(4),
    size.raw(5),
    size.raw(7.5),
    size.raw(10),
    size.raw(15),
    size.raw(20),
    size.raw(30),
  ];

  const sizeStr = sizes[index - 1];

  if (sizeStr === undefined) {
    throw new Error(`Size index ${index} out of bounds`);
  }

  return sizeStr;
}

size.raw = (multiplier: number) => `${multiplier}rem`;

/** Construct a StyledComponents theme object */
export const buildTheme = (
  darkMode: boolean,
  mainIn?: string,
  colorful = false,
): AtomicTheme => {
  // Guard against undefined during HMR re-initialization (e.g. useLocalStorage cold start)
  const safeMain = mainIn || '#1b50d8';
  const main = darkMode ? lighten(0.2, safeMain) : safeMain;
  const complementaryIn = complement(safeMain);
  const complementary = darkMode
    ? lighten(0.2, complementaryIn)
    : complementaryIn;
  const bg = darkMode ? '#000000' : '#ffffff';
  const text = darkMode ? '#fff' : '#000';
  // Colorful mode: content and text stay neutral for readability; the main
  // color shows in the app chrome (sidebar, navbar) via ChromeTheme, with a
  // barely-there tint on the body behind it. Tinting the full neutral ramp
  // reads as a monochrome wash, not as color.
  const bgBodyColorful = darkMode
    ? setLightness(0.045, setSaturation(0.25, safeMain))
    : setLightness(0.975, setSaturation(0.35, safeMain));
  const shadowColor = darkMode ? 'rgba(255,255,255,.15)' : 'rgba(0,0,0,0.07)';
  const shadowColorIntense = darkMode
    ? 'rgba(255,255,255,.3)'
    : 'rgba(0,0,0,0.2)';

  return {
    darkMode,
    colorful,
    fontFamilyHeader:
      "'Montserrat', 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif",
    fontFamily:
      "'Open Sans', 'Helvetica Neue', 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif",
    boxShadow: `0 0 10px 0px ${shadowColor}`,
    boxShadowIntense: `0 0 22px 0px ${shadowColorIntense}`,
    boxShadowSoft: `0px 1.5px 2.2px rgba(0, 0, 0, 0.02),
    0px 3.5px 5.3px rgba(0, 0, 0, 0.028), 0px 6.6px 10px rgba(0, 0, 0, 0.035),
    0px 11.8px 17.9px rgba(0, 0, 0, 0.042),
    0px 22.1px 33.4px rgba(0, 0, 0, 0.05), 0px 53px 80px rgba(0, 0, 0, 0.07);`,
    // The same lift for something as small as a button, kept within about
    // 1rem: the soft shadow's 80px blur is cut off by any scroll area a
    // button sits in, such as a dialog's content or the sidebar.
    boxShadowButton: `0px 1.5px 2.2px rgba(0, 0, 0, 0.04),
    0px 3.5px 5.3px rgba(0, 0, 0, 0.055), 0px 6.6px 10px rgba(0, 0, 0, 0.07);`,
    containerWidth: 40,
    containerWidthWide: '900px',
    fontSizeBody: 1,
    fontSizeH1: 1.5,
    sideBarWidth: 15,
    margin: 1,
    radius: '9px',
    heights: {
      breadCrumbBar: breadCrumbBarHeight,
      floatingSearchBarPadding: floatingSearchBarPadding,
      fullPage: `100%`,
    },
    size,
    colors: {
      main,
      mainLight: darkMode ? lighten(0.08)(main) : lighten(0.08)(main),
      mainDark: darkMode ? darken(0.08)(main) : darken(0.08)(main),
      complementary,
      bg: bg,
      // Use pitch black for dark mode
      bgBody: colorful ? bgBodyColorful : darkMode ? bg : darken(0.02)(bg),
      mainSelectedBg: setLightness(darkMode ? 0.05 : 0.97, main),
      mainSelectedFg: setLightness(darkMode ? 0.7 : 0.25, main),
      bg1: darkMode ? lighten(0.1)(bg) : darken(0.05)(bg),
      bg2: darkMode ? lighten(0.3)(bg) : darken(0.2)(bg),
      text,
      text1: darkMode ? darken(0.1)(text) : lighten(0.1)(text),
      textLight: darkMode ? darken(0.4)(text) : lighten(0.4)(text),
      textLight2: darkMode ? darken(0.8)(text) : lighten(0.8)(text),
      alert: '#cf5b5b',
      alertLight: '#e66f6f',
      warning: '#f5a623',
      // Readable on bg in both modes; for confirmations and "done" states.
      success: darkMode ? '#4cc27a' : '#237a42',
      diff: {
        addedBg: '#e4ffe4',
        addedFg: '#003500',
        removedBg: '#ffcdcd',
        removedFg: '#2d0000',
      },
    },
    animation: {
      duration: `${animationDuration}ms`,
    },
    zIndex,
  };
};

/** The theme every Atomic app hands to styled-components' ThemeProvider. */
export interface AtomicTheme {
  /** If true, make things dark */
  darkMode: boolean;
  /** If true, the app chrome (via ChromeTheme) is tinted with the main color */
  colorful: boolean;
  fontFamilyHeader: string;
  fontFamily: string;
  /** Body font size in rem */
  fontSizeBody: number;
  /** Header font size in rem */
  fontSizeH1: number;
  boxShadow: string;
  boxShadowIntense: string;
  boxShadowSoft: string;
  boxShadowButton: string;
  /**
   * @deprecated
   * use size() instead
   */
  margin: number;
  /** Width of the container, in rem */
  containerWidth: number;
  /** Width of the container */
  containerWidthWide: string;
  /** Width of the sidebar, in rem */
  sideBarWidth: number;
  /** Roundness of some elements / Border radius */
  radius: string;
  /** All theme colors */
  heights: {
    breadCrumbBar: string;
    fullPage: string;
    floatingSearchBarPadding: string;
  };

  /**
   * Function that returns a size in rem for the given index.
   * Based on the following ratio:
   * 1) size.raw(0.25),
   * 2) size.raw(0.5),
   * 3) size.raw(1),
   * 4) size.raw(1.25),
   * 5) size.raw(1.5),
   * 6) size.raw(1.75),
   * 7) size.raw(2),
   * 8) size.raw(3),
   * 9) size.raw(4),
   * 10) size.raw(5),
   * 11) size.raw(7.5),
   * 12) size.raw(10),
   * 13) size.raw(15),
   * 14) size.raw(20),
   * 15) size.raw(30),
   *
   * When given no index it returns the default size (3)
   */
  size: typeof size;
  colors: {
    /** Main accent color, used for links */
    main: string;
    /** Slightly lighter version of Main accent color */
    mainLight: string;
    /** Slightly darker version of Main accent color */
    mainDark: string;
    /** Background color of selected items */
    mainSelectedBg: string;
    /** Foreground color of selected items */
    mainSelectedFg: string;
    /** Complementary color of main */
    complementary: string;
    /** The background color of the body, which is subtly different from bg */
    bgBody: string;
    /** Most common background color */
    bg: string;
    /** Subtle background color */
    bg1: string;
    /** Subtle background color */
    bg2: string;
    /** Main (body) text color */
    text: string;
    /** Sublty different hue of the main text color */
    text1: string;
    /** Lighter shade of text */
    textLight: string;
    /** Lighter shade of text, not accessible for some */
    textLight2: string;
    /** Error / warning color */
    alert: string;
    alertLight: string;
    warning: string;
    /** Confirmation / done color */
    success: string;
    diff: {
      addedBg: string;
      addedFg: string;
      removedBg: string;
      removedFg: string;
    };
  };
  animation: {
    duration: string;
  };
  zIndex: typeof zIndex;
}
