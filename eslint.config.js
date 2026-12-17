import globals from 'globals';

import production from 'eslint-plugin-resilient/production';

const sourceFiles = ['api/**/*.js', 'lib/**/*.js', 'public/**/*.js', 'scripts/**/*.mjs', 'src/**/*.js', 'test/**/*.js'];

export default [
    ...production({
        files: sourceFiles,
        ignores: ['node_modules/**', 'dist/**', '.vercel/**', '.npm-cache/**'],
        frameworks: {},
        aliases: {
            '/draft-storage.js': 'public/draft-storage.js',
            '/editor.js': 'src/editor.js',
            '/image-defaults.js': 'public/image-defaults.js',
            '/message-limits.js': 'public/message-limits.js'
        }
    }),
    {
        files: ['public/**/*.js', 'src/**/*.js'],
        languageOptions: { globals: globals.browser }
    }
];
