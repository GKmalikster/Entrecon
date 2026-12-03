// Entry point for Vercel: it runs this Express app as one serverless function.
// Render and Docker start server/src/index.js directly.
const express = require('express'); // lets Vercel recognise this file as an Express app
const app = require('./server/src/index.js');
module.exports = app;
