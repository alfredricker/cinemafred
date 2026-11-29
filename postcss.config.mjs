/** @type {import('postcss-load-config').Config} */
const config = {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
    './postcss-chrome69.cjs': {},
  },
};

export default config;