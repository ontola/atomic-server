import { afterEach, describe, expect, it, vi } from 'vitest';
import { withCapabilities } from './ollamaCapabilities';

const URL = 'http://localhost:11434/';
const model = (name: string, capabilities?: string[]) => ({
  name,
  model: name,
  capabilities,
});

afterEach(() => vi.unstubAllGlobals());

const stubShow = (answer: (name: string) => Response) => {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
    answer(JSON.parse(init.body as string).model),
  );
  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
};

describe('withCapabilities', () => {
  it('asks Ollama only for models whose capabilities are not listed', async () => {
    const fetchMock = stubShow(() =>
      Response.json({ capabilities: ['completion', 'tools'] }),
    );
    const listed = model('listed', ['completion']);

    expect(await withCapabilities(URL, [listed, model('old')])).toEqual([
      listed,
      model('old', ['completion', 'tools']),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/show');

    await withCapabilities(URL, [listed, model('old')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when there is one model', async () => {
    const fetchMock = stubShow(() => Response.json({}));
    await withCapabilities(URL, [model('only')]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a model when Ollama cannot describe it', async () => {
    stubShow(name =>
      name === 'broken'
        ? new Response('nope', { status: 500 })
        : Response.json({}),
    );
    const models = [model('broken'), model('silent')];
    expect(await withCapabilities(URL, models)).toEqual(models);
  });
});
