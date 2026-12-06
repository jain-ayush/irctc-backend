const express = require("express");
const gatewayService = require("../services/gatewayService");

const router = express.Router();

router.get("/", (req, res) => {
  res.json(gatewayService.getServiceInfo());
});

module.exports = router;
