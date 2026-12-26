// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';
import { useRehypeKatex } from '@tomic/resource-ui/components/datatypes/markdown/useRehypeKatex';

describe('useRehypeKatex', () => {
  // The first import of KaTeX and its CSS goes through vite's transform, which
  // took over 20 s on a loaded CI runner. Warm the module cache here, with its
  // own budget, so the test below measures the hook and not that cold import.
  // Importing the modules directly leaves the hook's own cache empty.
  beforeAll(async () => {
    await Promise.all([
      import('rehype-katex'),
      import('katex/dist/katex.min.css'),
    ]);
  }, 120_000);

  it('does not load KaTeX for text without a dollar sign', async () => {
    const { result } = renderHook(() => useRehypeKatex('plain **bold** text'));

    await new Promise(resolve => setTimeout(resolve, 50));

    expect(result.current).toBeUndefined();
  });

  it('loads the plugin once the text can contain math', async () => {
    const { result } = renderHook(() => useRehypeKatex('Energy: $E=mc^2$'));

    await waitFor(() => expect(result.current).toBeTypeOf('function'), {
      timeout: 5_000,
    });
  });

  it('gives text mounted after KaTeX has loaded the plugin itself', async () => {
    const first = renderHook(() => useRehypeKatex('Energy: $E=mc^2$'));
    await waitFor(() => expect(first.result.current).toBeTypeOf('function'), {
      timeout: 5_000,
    });

    const later = renderHook(() => useRehypeKatex('plain **bold** text'));

    expect(later.result.current).toBe(first.result.current);
  });
});
