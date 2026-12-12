const express = require('express');
const { requireAuth } = require('../middleware/auth.middleware');
const { createProxy } = require('../services/proxy')
const { ipRateLimit, endpointRateLimit, combinedRateLimit } = require('../middleware/rateLimiting.middleware');
const { config } = require('../config')

const router = express.Router();

const userServiceUrl = config.SERVICES.USER_SERVICE_URL.replace(/\/+$/, '');
const userServiceProxy = createProxy('userService', `${userServiceUrl}/api/v1`)

// public route
router.post(
    '/users/auth/login',
    endpointRateLimit(100, 900000), // 10 request per 15 minutes
    userServiceProxy
)

// private route
router.get(
    '/users/user/profile',
    requireAuth,
    combinedRateLimit(10, 900000), // 10 request per 15 minutes
    userServiceProxy
)

// Gateway health
router.get('/gateway/health', (req, res) =>{
    res.status(200).json({
        success: true,
        message: "API Gateway is healthy",
        timestamp: new Date().toString()
    })
})

module.exports = router