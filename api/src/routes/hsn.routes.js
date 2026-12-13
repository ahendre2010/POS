const express = require('express');
const router = express.Router();
const controller = require('../controllers/hsn.controller');
const { protect } = require('../middleware/auth');

router.use(protect);
router.get('/search', controller.search);
router.get('/rate-suggestion', controller.rateSuggestion);

module.exports = router;
