// The bundled Timecop revision imports this path directly. Remove this
// forwarding entry when its pin uses runtime.getCompileCacheStats().
module.exports = require("./platform/loader/compile-cache");
