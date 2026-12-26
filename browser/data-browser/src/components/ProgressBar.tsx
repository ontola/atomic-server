import { styled, keyframes } from 'styled-components';

interface ProgressBarProps {
  /** 0 to 100. Without it the bar only shows that something is going on. */
  value?: number;
  label?: string;
}

export const ProgressBar: React.FC<ProgressBarProps> = ({ value, label }) => {
  return <Progress value={value} max='100' aria-label={label} />;
};

const slide = keyframes`
  from { background-position: 100% 0; }
  to { background-position: -100% 0; }
`;

const Progress = styled.progress`
  --progress-bg: ${p => p.theme.colors.bg2};
  --progress-fg: ${p => p.theme.colors.main};
  --progress-radius: 2rem;
  --progress-height: 0.5rem;

  flex: 1;
  appearance: none;
  // Needed for the border radius to work on chrome
  overflow: hidden;

  // Firefox
  border-radius: var(--progress-radius);
  height: var(--progress-height);
  background-color: var(--progress-bg);
  border: none;

  &[value]::-moz-progress-bar {
    background-color: var(--progress-fg);
  }

  // Chrome & Safari
  &[value]::-webkit-progress-bar {
    background-color: var(--progress-bg);
    border-radius: var(--progress-radius);
    height: var(--progress-height);
  }

  &[value]::-webkit-progress-value {
    background-color: var(--progress-fg);
  }

  &:not([value]) {
    background-image: linear-gradient(
      90deg,
      transparent 25%,
      var(--progress-fg) 50%,
      transparent 75%
    );
    background-size: 200% 100%;
    animation: ${slide} 1.6s linear infinite;

    @media (prefers-reduced-motion: reduce) {
      animation: none;
      background-position: 50% 0;
    }
  }
  &:not([value])::-webkit-progress-bar {
    background: transparent;
  }
  &:not([value])::-moz-progress-bar {
    background: transparent;
  }
`;
