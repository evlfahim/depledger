# Changelog

All notable changes to this project are documented here.
This changelog follows Keep a Changelog and Semantic Versioning.

## [2.0.0] - 2026-05-01

### Breaking
- **API**: Remove the deprecated `legacyFetch` export; use `fetchJson` instead
- Drop support for Node 16; require Node 20 or newer

### Security
- Fix CVE-2026-12345: prototype pollution in option merging

### Added
- Add `createLedger` factory with typed options

## [1.5.0] - 2026-02-10

### Added
- feat: add streaming parser for large manifests
- Add `--offline` flag to skip network calls

### Fixed
- fix: correct version comparison for prerelease tags

## [1.4.2] - 2025-11-03

### Fixed
- fix: handle empty lockfiles without throwing
- Update documentation links

## [1.4.1] - 2025-09-20

### Fixed
- fix: avoid double-encoding scoped package names

## [1.4.0] - 2025-08-01

### Added
- Initial public release of the streaming API