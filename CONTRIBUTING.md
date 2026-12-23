# Contributing

Run `npm ci` and `npm test` with Node.js 22 or later. For a parser fix, include a small fixture that reproduces the issue and an assertion for the expected dates, signed amounts, balances or row errors.

Use generated statements in issues and pull requests. Reproduce the layout with fictional names, references, balances, dates and identifiers. Keep sample PDFs free of real account details and private document metadata.

For a release, check the build with `npm test`, inspect `npm pack --dry-run`, and test the tarball in a clean install. Review the exported package contents and confirm the npm scope before publishing.
