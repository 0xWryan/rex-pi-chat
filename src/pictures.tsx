import {Box, Text, type DOMElement} from 'ink';
import {useCallback, useContext, useState} from 'react';
import type {Picture} from './attachments.js';
import {IconContext} from './icons.js';
import {tr} from './locale.js';
import {HitBox} from './pointer.js';
import {clip} from './text.js';
import {color} from './theme.js';

export function PictureTile({
  picture,
  width,
  height,
  offset = 0,
  rows = height,
  large = false,
  onPress,
}: {
  picture: Picture;
  width: number;
  height: number;
  rows?: number;
  offset?: number;
  large?: boolean;
  onPress?: () => void;
}) {
  const layer = useContext(IconContext)?.images;
  const [failed, setFailed] = useState<Picture>();
  const fallback = !layer || failed === picture;
  const ref = useCallback(
    (node: DOMElement | null) => {
      if (!node || !layer || fallback) return;
      return layer.add(node, {picture, large, rows, offset, onFailure: () => setFailed(picture)});
    },
    [layer, picture, fallback, large, rows, offset],
  );
  return (
    <HitBox width={width} height={height} onPress={onPress} aria-role="button" aria-label={picture.name}>
      <Box
        ref={ref}
        width={width}
        height={height}
        alignItems="center"
        justifyContent="center"
        overflow="hidden"
      >
        {fallback && (
          <Text color={color.muted}>{clip(tr('无法预览 · ', 'Unavailable · ') + picture.name, width)}</Text>
        )}
      </Box>
    </HitBox>
  );
}

export function PictureStrip({
  pictures,
  width,
  onSelect,
}: {
  pictures: Picture[];
  width: number;
  onSelect: (picture: Picture) => void;
}) {
  const count = Math.max(1, Math.floor((width - 4) / 15));
  return (
    <Box height={4} width={width} paddingX={2} columnGap={1}>
      {pictures.slice(0, count).map((picture, index) => (
        <PictureTile key={index} picture={picture} width={14} height={4} onPress={() => onSelect(picture)} />
      ))}
    </Box>
  );
}

export function PictureViewer({
  picture,
  width,
  height,
  canOpen,
  error,
}: {
  picture: Picture;
  width: number;
  height: number;
  canOpen: boolean;
  error?: string;
}) {
  const hint = tr('Esc 返回', 'Esc Back') + (canOpen ? tr('   O 打开原图', '   O Open original') : '');
  return (
    <Box width={width} height={height} flexDirection="column" alignItems="center">
      <Text color={color.secondary}>
        {clip(picture.name + '  ·  ' + Math.ceil(picture.size / 1024) + ' KiB', width - 2)}
      </Text>
      <PictureTile picture={picture} large width={width - 2} height={height - 2} />
      <Text color={error ? color.error : color.muted}>{clip(error || hint, width - 2)}</Text>
    </Box>
  );
}
