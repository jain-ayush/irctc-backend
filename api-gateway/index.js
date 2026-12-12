const dotenv = require("dotenv");
dotenv.config();

const cookieParser = require("cookie-parser");
const express = require("express");
const helmet = require("helmet");
const {config} = require("./src/config");
const logger = require("./src/config/logger");
const {corsMiddleware} = require("./src/middleware/cors.middleware");
const errorMiddleware = require("./src/middleware/error.middleware");
const notFoundMiddleware = require("./src/middleware/notFound");
const reqMiddleware = require("./src/middleware/req.middleware");
const routes = require('./src/routes')
const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(corsMiddleware);
app.use(express.json());
app.use(cookieParser());
app.use(reqMiddleware);

app.use('/api', routes)
app.use(notFoundMiddleware);
app.use(errorMiddleware);
if (require.main === module) {
  const server = app.listen(config.PORT, () => {
    logger.info(`${config.SERVICE_NAME} listening`, { port: config.PORT });
  });

  function shutdown() {
    server.close((error) => {
      if (error) {
        logger.error("Failed to shut down cleanly", error);
        process.exitCode = 1;
      }
    });
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = app;
