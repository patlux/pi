// Lazy CommonJS thunk so lovely-mermaid is statically bundled in release builds
// without being evaluated until a Markdown message actually contains a Mermaid block.
const loadLovelyMermaid = () => require("lovely-mermaid");

module.exports = { loadLovelyMermaid };
