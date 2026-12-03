// Entry point for Vercel: it runs this Express app as one serverless function.
// Render and Docker start server/src/index.js directly.
require('express'); // lets Vercel recognise this file as an Express app
const { PassThrough } = require('stream');
const app = require('./server/src/index.js');

// Vercel reads the request body before calling the app and adds its own req/res helpers.
// Undo that here so Express, the JSON parser, file uploads and the Razorpay webhook behave
// exactly as they do on Render.
const readAll = (req) => new Promise((ok, no) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); req.on('error', no); });

module.exports = async function entrecon(req, res) {
  const pre = Object.getOwnPropertyDescriptor(req, 'body');
  if (pre && pre.get) {
    delete req.body;
    for (const k of ['send', 'json', 'status', 'redirect']) if (Object.prototype.hasOwnProperty.call(res, k)) delete res[k];
    const buf = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readAll(req);
    req.rawBody = buf;
    const type = String(req.headers['content-type'] || '');
    if (/json/i.test(type)) {
      req._body = true;   // tells Express's parsers the body is already read
      try { req.body = buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch (e) { req.body = {}; }
    } else if (/multipart/i.test(type)) {
      const pt = new PassThrough(); pt.end(buf);
      req.pipe = pt.pipe.bind(pt); req.unpipe = pt.unpipe.bind(pt); req.resume = pt.resume.bind(pt);
    }
  }
  return app(req, res);
};
