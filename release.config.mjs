export default {
  branches: ['main'],
  tagFormat: 'v${version}',
  plugins: [
    ['@semantic-release/commit-analyzer', { preset: 'conventionalcommits' }],
    ['@semantic-release/release-notes-generator', { preset: 'conventionalcommits' }],
    ['@semantic-release/github', {
      draftRelease: true,
      successComment: false,
      failComment: false,
      releasedLabels: false,
    }],
    ['@semantic-release/exec', {
      publishCmd: 'node scripts/release-images.mjs dispatch ${nextRelease.version}',
    }],
  ],
}
