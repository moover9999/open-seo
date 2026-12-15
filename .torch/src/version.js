// The version of this SDK. It is the same number in package.json, in the browser file (so a copied torch.js
// says which version it is) and in .torch/version.json inside every project (so `torch-app update` knows
// what a project has). A test keeps them equal. Rules for the number: a fix or a new option that existing
// apps can ignore is a new minor/patch version (1.x.y); anything that could break an existing app is 2.0.0
// and is published at /sdk/v2/, with /sdk/v1/ left exactly as it was.
export const SDK_VERSION = '1.6.0';
