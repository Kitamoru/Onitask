// Runtime web_search / web_fetch: валидация, парсинг выдачи и очистка HTML.
import { describe, expect, it, vi } from 'vitest';
import {
  createWebFetchTool,
  createWebSearchTool,
  parseBingResults,
  parseDuckDuckGoLiteResults,
  parseDuckDuckGoResults,
  parseTavilyExtractResult,
  parseTavilyResults,
  parseWikipediaSearchResults,
  validateWebFetchArgs,
  validateWebSearchArgs,
} from '../../supabase/functions/agent-runtime/webTools';
import { formatToolError } from '../../supabase/functions/agent-runtime/toolRegistry';

const makeCtx = () => ({
  supabase: {} as never,
  workspaceId: 'ws-1',
  taskId: 'task-1',
  executionId: 'exec-1',
  runId: 'run-1',
  agentName: 'agent-1',
  baseUrl: 'https://example.test',
  apiKey: 'secret',
});

const htmlResponse = (body: string, init: { status?: number; headers?: Record<string, string> } = {}) =>
  new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? { 'content-type': 'text/html; charset=utf-8' },
  });

describe('web_search / web_fetch: валидация и SSRF-защита', () => {
  it('web_search принимает только query и max_results в допустимых пределах', () => {
    expect(validateWebSearchArgs({}).ok).toBe(false);
    expect(validateWebSearchArgs({ query: 'цены', extra: 1 }).ok).toBe(false);
    expect(validateWebSearchArgs({ query: 'цены', max_results: 0 }).ok).toBe(false);
    expect(validateWebSearchArgs({ query: 'цены', max_results: 11 }).ok).toBe(false);
    expect(validateWebSearchArgs({ query: 'цены', max_results: 10 }).ok).toBe(true);
    expect(validateWebSearchArgs({ query: '  цены  ', max_results: 3 })).toEqual({
      ok: true,
      value: { query: 'цены', maxResults: 3 },
    });
  });

  it('web_fetch отвергает не-http(s), локальные и приватные адреса', () => {
    expect(validateWebFetchArgs({ url: 'file:///etc/passwd' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://localhost:3000/x' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://127.0.0.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://10.0.0.5/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://169.254.169.254/latest/meta-data' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://192.168.1.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://[::1]/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://198.18.0.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://192.0.2.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://198.51.100.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://203.0.113.1/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://[64:ff9b::1]/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://[2002::1]/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://[2001:db8::1]/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'http://localhost./' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'https://user:pass@example.com/' }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'https://example.com/page', max_chars: 100 }).ok).toBe(false);
    expect(validateWebFetchArgs({ url: 'https://example.com/page', max_chars: 800 })).toEqual({
      ok: true,
      value: { url: 'https://example.com/page', maxChars: 800 },
    });
    expect(validateWebFetchArgs({ url: 'https://example.com/page' })).toEqual({
      ok: true,
      value: { url: 'https://example.com/page', maxChars: 4000 },
    });
    expect(validateWebFetchArgs({ url: 'https://example.com/page', max_chars: 9000 })).toEqual({
      ok: true,
      value: { url: 'https://example.com/page', maxChars: 6000 },
    });
  });
});

describe('web_search: DuckDuckGo Lite, резерв DDG HTML и Bing', () => {
  const SEARCH_HTML = [
    '<div class="result"><a rel="nofollow" class="result__a" href="https://lenta.example/mandariny">Мандарины &amp; цены</a>',
    '<a class="result__snippet" href="https://lenta.example/mandariny">Цены за кг в <b>СПб</b></a></div>',
    '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
      encodeURIComponent('https://shop.example/prices?a=1&b=2') + '&rut=xyz">Магазин</a>',
    '<a class="result__snippet">Сравнение цен</a></div>',
  ].join('');
  const LITE_HTML = [
    '<table><tr><td>1.</td><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=' +
      encodeURIComponent('https://lenta.example/mandariny') + '&amp;rut=x" class=\'result-link\'>Мандарины &amp; цены</a></td></tr>',
    '<tr><td></td><td class=\'result-snippet\'>Цены за кг в <b>СПб</b></td></tr>',
    '<tr><td>2.</td><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=' +
      encodeURIComponent('https://shop.example/prices?a=1&b=2') + '&amp;rut=y" class=\'result-link\'>Магазин</a></td></tr>',
    '<tr><td></td><td class=\'result-snippet\'>Сравнение цен</td></tr></table>',
  ].join('');
  const bingRedirect = (target: string) =>
    'https://www.bing.com/ck/a?!&&p=x&u=a1' + Buffer.from(target).toString('base64url') + '&ntb=1';
  const BING_HTML = [
    '<ol><li class="b_algo" data-id><h2><a href="' + bingRedirect('https://lenta.example/mandariny') + '">Мандарины &amp; цены</a></h2>',
    '<p>Цены за кг в <strong>СПб</strong></p></li>',
    '<li class="b_algo"><h2><a href="https://shop.example/prices">Магазин</a></h2><p>Сравнение цен</p></li></ol>',
  ].join('');
  const searchOptions = {
    ddgLiteEndpoint: 'https://lite.test/lite/',
    searchEndpoint: 'https://search.test/html/',
    bingEndpoint: 'https://bing.test/search',
    wikiRuEndpoint: 'https://wiki-ru.test/w/api.php',
    wikiEnEndpoint: 'https://wiki-en.test/w/api.php',
  };

  it('парсит DuckDuckGo Lite: результат + сниппет из table и лимит', () => {
    const all = parseDuckDuckGoLiteResults(LITE_HTML, 8);
    expect(all).toEqual([
      { title: 'Мандарины & цены', url: 'https://lenta.example/mandariny', snippet: 'Цены за кг в СПб' },
      { title: 'Магазин', url: 'https://shop.example/prices?a=1&b=2', snippet: 'Сравнение цен' },
    ]);
    expect(parseDuckDuckGoLiteResults(LITE_HTML, 1)).toHaveLength(1);
  });

  it('парсит Bing: base64-редирект и прямой URL, заголовки, сниппеты и лимит', () => {
    const all = parseBingResults(BING_HTML, 8);
    expect(all).toEqual([
      { title: 'Мандарины & цены', url: 'https://lenta.example/mandariny', snippet: 'Цены за кг в СПб' },
      { title: 'Магазин', url: 'https://shop.example/prices', snippet: 'Сравнение цен' },
    ]);
    expect(parseBingResults(BING_HTML, 1)).toHaveLength(1);
  });

  it('парсит DuckDuckGo HTML: заголовки, прямые и редиректные ссылки, сниппеты и лимит', () => {
    const all = parseDuckDuckGoResults(SEARCH_HTML, 8);
    expect(all).toEqual([
      { title: 'Мандарины & цены', url: 'https://lenta.example/mandariny', snippet: 'Цены за кг в СПб' },
      { title: 'Магазин', url: 'https://shop.example/prices?a=1&b=2', snippet: 'Сравнение цен' },
    ]);
    expect(parseDuckDuckGoResults(SEARCH_HTML, 1)).toHaveLength(1);
  });

  it('основной DuckDuckGo Lite: GET-запрос и results, Bing не вызывается', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith('https://lite.test/lite/') ? htmlResponse(LITE_HTML) : htmlResponse(''),
    );
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'цены на мандарины', max_results: 1 });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('duckduckgo-lite');
    expect(res.results).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://lite.test/lite/?q=' + encodeURIComponent('цены на мандарины'));
    expect(init.method).toBe('GET');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('если DDG Lite пуст — переходит на DuckDuckGo HTML POST', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith('https://lite.test/lite/')
        ? htmlResponse('<html><body>Нет результатов</body></html>')
        : htmlResponse(SEARCH_HTML),
    );
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'цены на мандарины', max_results: 2 });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('duckduckgo');
    expect(res.results).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://search.test/html/');
    expect(init.method).toBe('POST');
    expect(String(init.body)).toContain('q=' + encodeURIComponent('цены на мандарины'));
  });

  it('Tavily — основной источник при заданном ключе: POST с Bearer, остальные не вызываются', async () => {
    const TAVILY_JSON = JSON.stringify({
      results: [
        {
          title: 'Лучшие сорта мандаринов',
          url: 'https://example.com/mandarins',
          content: 'Обзор сортов:  клементин,   сатсума...',
          score: 0.9,
        },
      ],
    });
    const fetchMock = vi.fn(async () =>
      htmlResponse(TAVILY_JSON, { headers: { 'content-type': 'application/json' } }),
    );
    const tool = createWebSearchTool({
      fetchImpl: fetchMock as unknown as typeof fetch,
      tavilyApiKey: 'tvly-test-key',
      tavilyEndpoint: 'https://tavily.test/search',
    });
    const res = await tool.execute!(makeCtx() as never, { query: 'сорта мандаринов', max_results: 5 });
    expect(res).toMatchObject({ ok: true, provider: 'tavily' });
    expect(res.results).toEqual([
      {
        title: 'Лучшие сорта мандаринов',
        url: 'https://example.com/mandarins',
        snippet: 'Обзор сортов: клементин, сатсума...',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://tavily.test/search');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tvly-test-key');
    expect(JSON.parse(String(init.body))).toMatchObject({
      query: 'сорта мандаринов',
      search_depth: 'advanced',
      chunks_per_source: 3,
      max_results: 5,
      include_answer: false,
    });
  });

  it('Tavily с пустой выдачей уступает резервному DuckDuckGo Lite', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://tavily.test/search') {
        return htmlResponse('{"results":[]}', { headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://lite.test/lite/')) return htmlResponse(LITE_HTML);
      return htmlResponse('');
    });
    const tool = createWebSearchTool({
      fetchImpl: fetchMock as unknown as typeof fetch,
      ...searchOptions,
      tavilyApiKey: 'tvly-test-key',
      tavilyEndpoint: 'https://tavily.test/search',
    });
    const res = await tool.execute!(makeCtx() as never, { query: 'цены на мандарины', max_results: 1 });
    expect(res).toMatchObject({ ok: true, provider: 'duckduckgo-lite' });
    expect(res.results).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('parseTavilyResults: заголовки, URL, очистка контента и лимит', () => {
    const parsed = parseTavilyResults(
      JSON.stringify({
        results: [
          { title: 'Сорт 1', url: 'https://a.example/1', content: '  Текст\n\nобзор  ' },
          { title: 'Сорт 2', url: 'https://a.example/2', content: 'Второй' },
        ],
      }),
      1,
    );
    expect(parsed).toEqual([
      { title: 'Сорт 1', url: 'https://a.example/1', snippet: 'Текст обзор' },
    ]);
  });

  it('если DDG пуст — Wikipedia отвечает раньше Bing и возвращает статьи', async () => {
    const WIKI_JSON = JSON.stringify({
      query: {
        search: [
          {
            title: 'Мандарин',
            snippet: '<span class="searchmatch">Мандарин</span> — вечнозелёное дерево, вид рода Цитрус.',
          },
        ],
      },
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://lite.test/lite/')) return htmlResponse('<html></html>');
      if (url.startsWith('https://search.test/html/')) return htmlResponse('<html></html>');
      if (url.startsWith('https://wiki-ru.test/w/api.php')) return htmlResponse(WIKI_JSON);
      return htmlResponse('<html></html>');
    });
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'сорта мандаринов', max_results: 5 });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('wikipedia');
    expect(res.results).toEqual([
      {
        title: 'Мандарин',
        url: 'https://ru.wikipedia.org/wiki/%D0%9C%D0%B0%D0%BD%D0%B4%D0%B0%D1%80%D0%B8%D0%BD',
        snippet: 'Мандарин — вечнозелёное дерево, вид рода Цитрус.',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2][0])).toContain('list=search');
  });

  it('если DDG и Wikipedia пусты — Bing как последний резерв, но нерелевантные результаты отбрасываются', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://lite.test/lite/')) return htmlResponse('<html></html>');
      if (url.startsWith('https://search.test/html/')) return htmlResponse('<html></html>');
      if (url.includes('wiki')) return htmlResponse('{"query":{"search":[]}}');
      return htmlResponse(BING_HTML);
    });
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'сорта мандаринов', max_results: 5 });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('bing');
    expect(res.results).toEqual([
      { title: 'Мандарины & цены', url: 'https://lenta.example/mandariny', snippet: 'Цены за кг в СПб' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[3][0])).toContain('mkt=en-US');
  });

  it('Bing-мусор с одним случайным совпадением токена не проходит фильтр', async () => {
    const JUNK_BING = [
      '<ol><li class="b_algo"><h2><a href="https://www.bestbuy.com/">Best Buy | Official Online Store</a></h2>',
      '<p>Shop Best Buy for electronics, computers and appliances.</p></li></ol>',
    ].join('');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('wiki')) return htmlResponse('{"query":{"search":[]}}');
      if (url.startsWith('https://bing.test/search')) return htmlResponse(JUNK_BING);
      return htmlResponse('<html></html>');
    });
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(
      makeCtx() as never,
      { query: 'best mandarin varieties ranking review', max_results: 5 },
    );
    expect(res).toMatchObject({ ok: false, error: 'no_results' });
  });

  it('пустая выдача всех источников — ошибка no_results, а не ok=true', async () => {
    const fetchMock = vi.fn(async () => htmlResponse('<html></html>', { status: 202 }));
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'цены на мандарины' });
    expect(res).toMatchObject({ ok: false, error: 'no_results' });
  });

  it('HTTP-ошибка всех поисковиков возвращается как tool error', async () => {
    const fetchMock = vi.fn(async () => htmlResponse('blocked', { status: 429, headers: { 'content-type': 'text/plain' } }));
    const tool = createWebSearchTool({ fetchImpl: fetchMock as unknown as typeof fetch, ...searchOptions });
    const res = await tool.execute!(makeCtx() as never, { query: 'цены' });
    expect(res).toMatchObject({ ok: false, error: 'search_failed', status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('parseWikipediaSearchResults: ссылки, очистка HTML и лимит', () => {
    const parsed = parseWikipediaSearchResults(
      JSON.stringify({
        query: {
          search: [
            { title: 'Сорта мандаринов', snippet: '<b>Мандарин</b> &amp; сорта' },
            { title: 'Клементин', snippet: 'Гибрид' },
          ],
        },
      }),
      1,
      'ru',
    );
    expect(parsed).toEqual([
      {
        title: 'Сорта мандаринов',
        url: 'https://ru.wikipedia.org/wiki/%D0%A1%D0%BE%D1%80%D1%82%D0%B0_%D0%BC%D0%B0%D0%BD%D0%B4%D0%B0%D1%80%D0%B8%D0%BD%D0%BE%D0%B2',
        snippet: 'Мандарин & сорта',
      },
    ]);
  });
});

describe('web_fetch: загрузка и очистка страниц', () => {
  const PAGE_HTML = [
    '<html><head><title>Цены &amp; скидки</title><style>.x{color:red}</style></head>',
    '<body><script>alert(1)</script><h1>Мандарины</h1>',
    '<p>Цена: 150&nbsp;руб.</p><p>' + 'а'.repeat(700) + '</p></body></html>',
  ].join('');
  const PUBLIC_HOSTS = async () => ['93.184.216.34'];

  it('возвращает очищенный текст, title и уважает max_chars + недоверенную метку', async () => {
    const fetchMock = vi.fn(async () => htmlResponse(PAGE_HTML));
    const tool = createWebFetchTool({
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://shop.example/prices', max_chars: 500 });
    expect(res.ok).toBe(true);
    expect(res.title).toBe('Цены & скидки');
    expect(String(res.text)).toContain('Мандарины');
    expect(String(res.text)).toContain('Цена: 150 руб.');
    expect(String(res.text)).not.toContain('alert(1)');
    expect(String(res.text)).not.toContain('color:red');
    expect(String(res.text).length).toBeLessThanOrEqual(500);
    expect(res.truncated).toBe(true);
    expect(res.untrusted).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://shop.example/prices');
    expect(init.redirect).toBe('manual');
    expect((fetchMock.mock.calls[0] as unknown[])[2]).toEqual(['93.184.216.34']);
  });

  it('следует публичному редиректу и блокирует редирект на приватный адрес', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(htmlResponse('', { status: 302, headers: { location: 'https://final.example/page' } }))
      .mockResolvedValueOnce(htmlResponse('<html><body>Готово: страница успешно загружена. Это достаточно длинный текст для проверки редиректа.</body></html>'));
    const tool = createWebFetchTool({
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const ok = await tool.execute!(makeCtx() as never, { url: 'https://start.example/' });
    expect(ok.ok).toBe(true);
    expect(ok.url).toBe('https://final.example/page');
    expect(String(ok.text)).toContain('Готово');

    const blockedFetch = vi.fn(async () =>
      htmlResponse('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }),
    );
    const blockedTool = createWebFetchTool({
      fetchPinnedImpl: blockedFetch as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const blocked = await blockedTool.execute!(makeCtx() as never, { url: 'https://start.example/' });
    expect(blocked).toMatchObject({ ok: false, error: 'blocked_url' });
    expect(blockedFetch).toHaveBeenCalledTimes(1);
  });

  it('блокирует домен, DNS которого указывает на приватный IP', async () => {
    const fetchMock = vi.fn(async () => htmlResponse('<html><body>ok</body></html>'));
    const tool = createWebFetchTool({
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: async () => ['127.0.0.1'],
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://evil.example/' });
    expect(res).toMatchObject({ ok: false, error: 'blocked_url' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fail-closed: пустой/упавший DNS и смешанный ответ с приватным IP блокируются', async () => {
    const emptyFetch = vi.fn(async () => htmlResponse('<html><body>ok</body></html>'));
    const emptyTool = createWebFetchTool({ fetchPinnedImpl: emptyFetch as never, resolveHosts: async () => [] });
    expect(await emptyTool.execute!(makeCtx() as never, { url: 'https://empty.example/' })).toMatchObject({
      ok: false, error: 'blocked_url',
    });
    expect(emptyFetch).not.toHaveBeenCalled();

    const throwFetch = vi.fn(async () => htmlResponse('<html><body>ok</body></html>'));
    const throwTool = createWebFetchTool({
      fetchPinnedImpl: throwFetch as never,
      resolveHosts: async () => { throw new Error('dns down'); },
    });
    expect(await throwTool.execute!(makeCtx() as never, { url: 'https://dnsfail.example/' })).toMatchObject({
      ok: false, error: 'blocked_url',
    });
    expect(throwFetch).not.toHaveBeenCalled();

    const mixedFetch = vi.fn(async () => htmlResponse('<html><body>ok</body></html>'));
    const mixedTool = createWebFetchTool({
      fetchPinnedImpl: mixedFetch as never,
      resolveHosts: async () => ['93.184.216.34', '10.0.0.5'],
    });
    expect(await mixedTool.execute!(makeCtx() as never, { url: 'https://mixed.example/' })).toMatchObject({
      ok: false, error: 'blocked_url',
    });
    expect(mixedFetch).not.toHaveBeenCalled();
  });

  it('без fetchPinnedImpl прямое чтение отключено (direct_fetch_unavailable)', async () => {
    const tool = createWebFetchTool({ resolveHosts: PUBLIC_HOSTS });
    expect(await tool.execute!(makeCtx() as never, { url: 'https://example.com/' })).toMatchObject({
      ok: false, error: 'direct_fetch_unavailable',
    });
  });

  it('редирект на домен с приватным DNS блокируется до второго запроса', async () => {
    const fetchPinned = vi.fn(async () =>
      htmlResponse('', { status: 302, headers: { location: 'https://evil.example/secret' } }),
    );
    const resolveHosts = vi.fn(async (host: string) =>
      host === 'evil.example' ? ['10.0.0.7'] : ['93.184.216.34'],
    );
    const tool = createWebFetchTool({
      fetchPinnedImpl: fetchPinned as never,
      resolveHosts: resolveHosts as never,
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://start.example/' });
    expect(res).toMatchObject({ ok: false, error: 'blocked_url' });
    expect(fetchPinned).toHaveBeenCalledTimes(1);
    expect(resolveHosts).toHaveBeenCalledWith('evil.example');
  });

  it('таймаут и неподдерживаемый content-type возвращаются как tool error', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const timeoutTool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => { throw abortError; }) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    expect(await timeoutTool.execute!(makeCtx() as never, { url: 'https://example.com/' })).toMatchObject({
      ok: false,
      error: 'timeout',
    });

    const pdfTool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => htmlResponse('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } })) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    expect(await pdfTool.execute!(makeCtx() as never, { url: 'https://example.com/file.pdf' })).toMatchObject({
      ok: false,
      error: 'unsupported_content_type',
    });
  });

  it('web_fetch читает SVG и CSS как текст, чтобы извлечь фирменные цвета', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#F26522" d="M0 0h10v10z"/></svg>';
    const svgTool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => htmlResponse(svg, { headers: { 'content-type': 'image/svg+xml' } })) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const svgRes = await svgTool.execute!(makeCtx() as never, { url: 'https://example.com/logo.svg' });
    expect(svgRes).toMatchObject({ ok: true, content_type: 'image/svg+xml' });
    expect(String(svgRes.text)).toContain('#F26522');

    const css = '.brand{color:#EB5A0A;background:#FFE4B8}';
    const cssTool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => htmlResponse(css, { headers: { 'content-type': 'text/css; charset=utf-8' } })) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const cssRes = await cssTool.execute!(makeCtx() as never, { url: 'https://example.com/site.css' });
    expect(cssRes).toMatchObject({ ok: true });
    expect(String(cssRes.text)).toContain('#EB5A0A');
  });

  it('HTTP-ошибка страницы возвращает статус и подсказку не повторять URL', async () => {
    const tool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => htmlResponse('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } })) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://blocked.example/' });
    expect(res).toMatchObject({ ok: false, error: 'http_error', status: 403 });
    expect(String(res.hint)).toContain('Не повторяй этот адрес');
  });

  it('JS-заглушка без читаемого текста → empty_page, а не ok=true', async () => {
    const tool = createWebFetchTool({
      fetchPinnedImpl: vi.fn(async () => htmlResponse('<html><head><title>App</title></head><body><div id="root"></div><script>window.__DATA__={};</script></body></html>')) as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://spa.example/' });
    expect(res).toMatchObject({ ok: false, error: 'empty_page', status: 200 });
    expect(String(res.hint)).toContain('Не повторяй этот URL');
  });

  it('web_fetch: таймаут покрывает чтение зависшего тела, а не только заголовки', async () => {
    const hangingFetch = vi.fn((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () => {
              controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }
          controller.enqueue(new TextEncoder().encode('<html><body>'));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } }));
    });
    const tool = createWebFetchTool({
      fetchPinnedImpl: hangingFetch as never,
      fetchTimeoutMs: 40,
      resolveHosts: PUBLIC_HOSTS,
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://example.com/' });
    expect(res).toMatchObject({ ok: false, error: 'timeout' });
  });

  it('web_search: зависшие тела всех источников ограничены общим таймаутом', async () => {
    const hangingFetch = vi.fn((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () => {
              controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }
          controller.enqueue(new TextEncoder().encode('<html><body>'));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } }));
    });
    const tool = createWebSearchTool({
      fetchImpl: hangingFetch as unknown as typeof fetch,
      searchTimeoutMs: 20,
      searchTotalTimeoutMs: 50,
      ddgLiteEndpoint: 'https://lite.test/lite/',
      searchEndpoint: 'https://search.test/html/',
      bingEndpoint: 'https://bing.test/search',
    });
    const started = Date.now();
    const res = await tool.execute!(makeCtx() as never, { query: 'цены' });
    expect(res).toMatchObject({ ok: false, error: 'search_failed' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(
      (res.attempts as Array<{ error: string }>).every((attempt) => attempt.error === 'timeout'),
    ).toBe(true);
  });

  it('web_fetch использует Tavily Extract при ключе и возвращает markdown', async () => {
    const RAW = '# Лучшие сорта мандаринов\n\n' + 'Клементин, сатсума, муркотт. '.repeat(30);
    const fetchMock = vi.fn(async () =>
      htmlResponse(JSON.stringify({ results: [{ url: 'https://example.com/page', raw_content: RAW }], failed_results: [] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    const tool = createWebFetchTool({
      fetchImpl: fetchMock as unknown as typeof fetch,
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: PUBLIC_HOSTS,
      tavilyApiKey: 'tvly-test-key',
      tavilyExtractEndpoint: 'https://tavily.test/extract',
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://example.com/page', max_chars: 1000 });
    expect(res).toMatchObject({
      ok: true,
      provider: 'tavily-extract',
      title: 'Лучшие сорта мандаринов',
      content_type: 'text/markdown',
    });
    expect(String(res.text)).toContain('Клементин');
    expect(String(res.text).length).toBeLessThanOrEqual(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(url).toBe('https://tavily.test/extract');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tvly-test-key');
    expect(JSON.parse(String(init.body))).toMatchObject({
      urls: ['https://example.com/page'],
      extract_depth: 'basic',
      format: 'markdown',
    });
  });

  it('web_fetch откатывается на прямое чтение, если Tavily Extract не смог извлечь страницу', async () => {
    const PAGE_HTML = '<html><head><title>Цены</title></head><body><p>' + 'Мандарины цена 150 руб. '.repeat(20) + '</p></body></html>';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://tavily.test/extract') {
        return htmlResponse(JSON.stringify({ results: [], failed_results: [{ url: 'https://example.com/page', error: 'timeout' }] }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return htmlResponse(PAGE_HTML);
    });
    const tool = createWebFetchTool({
      fetchImpl: fetchMock as unknown as typeof fetch,
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: PUBLIC_HOSTS,
      tavilyApiKey: 'tvly-test-key',
      tavilyExtractEndpoint: 'https://tavily.test/extract',
    });
    const res = await tool.execute!(makeCtx() as never, { url: 'https://example.com/page' });
    expect(res.ok).toBe(true);
    expect(res.provider).toBeUndefined();
    expect(res.title).toBe('Цены');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://example.com/page');
  });

  it('parseTavilyExtractResult: успех, обрезка, failed_results и не-JSON', () => {
    const ok = parseTavilyExtractResult(
      JSON.stringify({ results: [{ url: 'https://a.example/', raw_content: 'x'.repeat(120) }] }),
      'https://a.example/',
      50,
    );
    expect(ok).toMatchObject({ ok: true, url: 'https://a.example/', truncated: true });
    if (ok.ok) expect(ok.text).toHaveLength(50);

    expect(
      parseTavilyExtractResult(
        JSON.stringify({ results: [], failed_results: [{ error: 'timeout' }] }),
        'https://a.example/',
        500,
      ),
    ).toMatchObject({ ok: false, error: 'extract_failed' });
    expect(parseTavilyExtractResult('not json', 'https://a.example/', 500)).toMatchObject({
      ok: false,
      error: 'bad_response',
    });
  });

  it('web_search и web_fetch не ходят в сеть после дедлайна прогона', async () => {
    const searchFetch = vi.fn(async () => htmlResponse('<html></html>'));
    const searchTool = createWebSearchTool({
      fetchImpl: searchFetch as unknown as typeof fetch,
    });
    const searchRes = await searchTool.execute!(
      { ...makeCtx(), deadlineAt: Date.now() - 1 } as never,
      { query: 'цены' },
    );
    expect(searchFetch).not.toHaveBeenCalled();
    expect(searchRes).toMatchObject({ ok: false, error: 'search_failed' });

    const fetchMock = vi.fn(async () => htmlResponse('<html><body>' + 'x'.repeat(200) + '</body></html>'));
    const fetchTool = createWebFetchTool({
      fetchPinnedImpl: fetchMock as never,
      resolveHosts: PUBLIC_HOSTS,
    });
    const fetchRes = await fetchTool.execute!(
      { ...makeCtx(), deadlineAt: Date.now() - 1 } as never,
      { url: 'https://example.com/' },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchRes).toMatchObject({ ok: false, error: 'timeout' });
  });
});

describe('formatToolError: статус в логах', () => {
  it('добавляет HTTP-статус к коду ошибки', () => {
    expect(formatToolError({ error: 'http_error', status: 401 })).toBe('http_error (HTTP 401)');
    expect(formatToolError({ error: 'empty_page' })).toBe('empty_page');
    expect(formatToolError({ message: 'boom' })).toBe('boom');
  });
});

