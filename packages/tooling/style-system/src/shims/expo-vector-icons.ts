import React from 'react';

function MaterialIcons({
  name,
  size = 24,
  color = '#000',
  style,
}: {
  name: string;
  size?: number;
  color?: string;
  style?: object;
}) {
  return React.createElement('span', {
    style: {
      fontSize: size,
      color,
      fontFamily: 'Material Icons',
      fontWeight: 'normal',
      fontStyle: 'normal',
      lineHeight: 1,
      letterSpacing: 'normal',
      textTransform: 'none',
      display: 'inline-block',
      whiteSpace: 'nowrap',
      wordWrap: 'normal',
      direction: 'ltr',
      WebkitFontSmoothing: 'antialiased',
      ...(style as object),
    },
    children: name,
    'aria-hidden': 'true',
  });
}

export default MaterialIcons;
