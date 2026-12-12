const winston = require('winston');
const {config} = require('.');

const logger = winston.createLogger({
     level: config.LOG_LEVEL,
     defaultMeta: {service: config.SERVICE_NAME},
     format: winston.format.combine(
          winston.format.timestamp(),
          winston.format.printf(({level, message, timestamp, service, ...details}) =>{
               const metadata = Object.keys(details).length
                    ? ` ${JSON.stringify(details)}`
                    : "";
               return `[${timestamp}] [${level}] [${service}]: ${message}${metadata}`
          })
     ),
     transports: [new winston.transports.Console()]
})

module.exports = logger;