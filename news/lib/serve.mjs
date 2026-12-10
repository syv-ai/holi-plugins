import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.mjs';
import { createAgent } from './agent.mjs';
import { createNews } from './news.mjs';
import { createSourceReader } from './sources.mjs';

const web = new URL('../web/', import.meta.url);
const files = {'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
export function createNewsServer({ port, news }) {
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  return createServer(async (req, res) => {
    const send = (status, body, type='application/json; charset=utf-8') => { res.writeHead(status, {'content-type':type,'x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; img-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors file: http://localhost:5173 http://127.0.0.1:5173"}); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
    try {
      if (!hosts.has(req.headers.host ?? '')) return send(421,{ok:false,code:'INVALID',message:'Invalid host'});
      const acceptedOrigin = `http://${req.headers.host}`;
      if (req.headers.origin && req.headers.origin !== acceptedOrigin) return send(403,{ok:false,code:'INVALID',message:'Invalid origin'});
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(403,{ok:false,code:'INVALID',message:'Invalid request'});
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname.startsWith('/api/')) {
        if (req.method !== 'POST' || req.headers['x-news'] !== '1' || !(req.headers['content-type'] ?? '').startsWith('application/json')) return send(403,{ok:false,code:'INVALID',message:'Invalid request'});
        const body = await readBody(req);
        try {
          const routes = {status: async b => {exact(b,[]); return news.snapshot();}, preferences: b => news.savePreferences(b), feedback: b => news.feedback(b), prepare: async b => {exact(b,[]); return news.prepare();}, stop: async b => {exact(b,[]); return news.stop();}};
          const result = await (routes[pathname.slice(5)] ?? (() => {throw Object.assign(new Error('Unknown operation'),{code:'INVALID'}); }))(body);
          return send(200,{ok:true,value:result});
        } catch (error) { return send(200,{ok:false,code:['INVALID','CONFLICT','BUSY','UNAVAILABLE'].includes(error.code)?error.code:'INTERNAL',message:error.message}); }
      }
      const file = files[pathname];
      if (req.method !== 'GET' || !file) return send(404,{ok:false,code:'INVALID',message:'Not found'});
      const type = file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8';
      return send(200,await readFile(new URL(file,web)),type);
    } catch (error) { return send(400,{ok:false,code:'INVALID',message:'Invalid request'}); }
  });
}
async function readBody(req) { let data=''; for await (const chunk of req) { data+=chunk; if(Buffer.byteLength(data)>65536) throw new Error('Body too large'); } const body=JSON.parse(data); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body'); return body; }
function exact(value, keys) { if (Object.keys(value).some(key=>!keys.includes(key))) throw Object.assign(new Error('Unknown fields'),{code:'INVALID'}); }
const args = process.argv.slice(2);
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const vault = args[args.indexOf('--vault')+1]; const port = Number(args[args.indexOf('--port')+1]);
  if (!vault || !Number.isInteger(port)) process.exit(2);
  const news = createNews({store:createStore(vault),sources:createSourceReader(),agent:createAgent()});
  const server=createNewsServer({port,news}); server.listen(port,'127.0.0.1');
  process.on('SIGTERM',()=>{ server.close(); news.close(); });
}
