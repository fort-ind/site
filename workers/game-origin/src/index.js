import config from '../games.json';

const ALLOWED = new Set(Object.keys(config.games));

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const label = url.hostname.split('.')[0];
    const slug = label.startsWith(env.HOST_PREFIX) ? label.slice(env.HOST_PREFIX.length) : '';
    if (!ALLOWED.has(slug)) return new Response('Not Found', { status: 404 });
    let key;
    try {
      key = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (key === '' || key.endsWith('/')) key += 'index.html';
    if (key.split('/').some((part) => part === '..' || part === '.')) return new Response('Not Found', { status: 404 });
    const prefix = config.games[slug].prefix ?? `${slug}/`;
    const object = await env.GAMES.get(`${prefix}${key}`, { onlyIf: request.headers, range: request.headers });
    if (!object) return new Response('Not Found', { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('accept-ranges', 'bytes');
    if (!('body' in object)) return new Response(null, { status: 304, headers });
    let status = 200;
    if (object.range && request.headers.has('range')) {
      const offset = 'suffix' in object.range ? object.size - object.range.suffix : (object.range.offset ?? 0);
      const length = 'suffix' in object.range ? object.range.suffix : (object.range.length ?? object.size - offset);
      headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
      status = 206;
    }
    return new Response(request.method === 'HEAD' ? null : object.body, { status, headers });
  },
};
