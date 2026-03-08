const fs = require('fs');
let code = fs.readFileSync('/Users/nivesh/capy-bridge/modules/instagram/routes.js', 'utf-8');

const postRoute = `
  router.post('/actions/post', async (req, res) => {
    try {
      const { accountId, imagePath, caption } = req.body;
      const result = await actions.createPost(accountId, { imagePath, caption });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
`;

// Insert after the screenshot route
code = code.replace(
  "router.post('/actions/screenshot'",
  postRoute + "\n  router.post('/actions/screenshot'"
);

// Register handler
code = code.replace(
  "actionQueue.registerHandler('getProfileStats', actions.getProfileStats);",
  "actionQueue.registerHandler('getProfileStats', actions.getProfileStats);\n  actionQueue.registerHandler('post', actions.createPost);"
);

fs.writeFileSync('/Users/nivesh/capy-bridge/modules/instagram/routes.js', code);
console.log('Post route added successfully');
