const express = require('express');
const router = express.Router();
const controller = require('../controllers/setup.controller');
const { protect } = require('../middleware/auth');

router.use(protect);
router.get('/catalog', controller.catalogMenu);
router.post('/seed-catalog', controller.seedCatalog);
router.get('/item-types', controller.itemTypes);
router.delete('/item-types/:id', controller.deleteItemType);

module.exports = router;
