const { NotFoundError } = require("../utils/error.js");

module.exports = function notFound(req, res, next) {
  next(new NotFoundError(`Route not found: ${req.method} ${req.originalUrl}`));
};
