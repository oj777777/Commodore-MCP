// SPDX-License-Identifier: GPL-3.0-or-later
import {
  charMapToAsm,
  charsetToAsm,
  spriteToAsm,
  type CharMapAsset,
  type CharsetAsset,
  type SpriteAsset
} from './assets'
import type { SidSong } from '../sid/model'
import { playerSourceFor } from '../sid/player'

export type InsertKind = 'sprite' | 'charset' | 'charmap' | 'sidsong'
export type InsertAsset = SpriteAsset | CharsetAsset | CharMapAsset | SidSong

/**
 * Return the exact assembly block for an asset, ready to insert into source.
 *
 * The labels are stable by design: user code can include the exported data
 * without needing to rename anything. A custom label overrides the primary
 * label; the char-map colour table follows it with a `_color` suffix.
 *
 * A SID song inserts its complete self-contained player and data, with the
 * `sid_song` label marking the start of the data block. Generation validates
 * first: an unplayable song throws `SidPlaybackError` and no partial snippet is
 * returned.
 */
export function insertSnippet(kind: InsertKind, asset: InsertAsset, label?: string): string {
  switch (kind) {
    case 'sprite':
      return spriteToAsm(asset as SpriteAsset, label ?? 'sprite_data')
    case 'charset':
      return charsetToAsm(asset as CharsetAsset, label ?? 'charset')
    case 'charmap':
      // Keep the serializer's default `color_data` when no label is given;
      // passing the default screen label explicitly would rename the colour
      // table to `screen_data_color`.
      return label === undefined
        ? charMapToAsm(asset as CharMapAsset)
        : charMapToAsm(asset as CharMapAsset, label)
    case 'sidsong':
      return playerSourceFor(asset as SidSong, { songLabel: label ?? 'sid_song' })
  }
}
