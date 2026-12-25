import { presetColors } from '@tomic/ui/themeTokens';

/** Default colors for new tags — the app's muted preset palette */
export const tagColours = presetColors;

/** What a palette colour is called, for people who cannot see the swatch. */
export function tagColourName(color: string): string {
  switch (color) {
    case '#4C6FA5':
      return 'Blue';
    case '#6E9B7B':
      return 'Green';
    case '#CC7B54':
      return 'Orange';
    case '#B5657A':
      return 'Pink';
    case '#CC9A44':
      return 'Yellow';
    case '#7C7BB8':
      return 'Purple';
    case '#4E9B96':
      return 'Teal';
    case '#A9825E':
      return 'Brown';
    default:
      return color;
  }
}
