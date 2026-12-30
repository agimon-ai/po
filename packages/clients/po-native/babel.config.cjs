// babel-preset-expo already registers the react-native-worklets plugin; do not add it here.
module.exports = function babelConfig(api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    plugins: [
      [
        'react-native-unistyles/plugin',
        { root: 'src', autoProcessPaths: [require('node:path').join(__dirname, 'src')] },
      ],
    ],
  };
};
