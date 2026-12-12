const express = require('express');
const {getUserContext} = require('../middleware/getUserContext.middleware');
// const { internalAuth } = require('../middleware/internalAuth.middleware');
const { requireAuth } = require('../middleware/auth.middleware')
const { getProfile, updateProfile, deleteProfile, getUserInternal } = require('../controllers/user.contoller');

const router = express.Router();

router.get("/profile", requireAuth, getProfile);
router.put("/profile", requireAuth, updateProfile);
router.delete("/profile", requireAuth, deleteProfile);

// router.get("/internal/:userId", internalAuth, getUserInternal);

module.exports = router;