import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildMp3MetadataArgs, withMp3MetadataExport } from '../src/mp3-metadata.js';

function hasBinary(cmd: string): boolean {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const hasFfmpegAndFfprobe = hasBinary(process.env.FFMPEG_PATH?.trim() || 'ffmpeg') && hasBinary('ffprobe');

describe('mp3 metadata export', () => {
  it('builds a codec-copy ffmpeg remux with student-facing title and artist tags', () => {
    expect(
      buildMp3MetadataArgs('/tmp/input.mp3', '/tmp/output.mp3', {
        title: 'Updating Old Goals - Study Text',
        artist: 'ESL Pipeline',
      }),
    ).toEqual([
      '-y',
      '-i',
      '/tmp/input.mp3',
      '-metadata',
      'title=Updating Old Goals - Study Text',
      '-metadata',
      'artist=ESL Pipeline',
      '-codec',
      'copy',
      '/tmp/output.mp3',
    ]);
  });

  it('propagates ffmpeg startup failures', async () => {
    const previous = process.env.FFMPEG_PATH;
    process.env.FFMPEG_PATH = '/definitely/missing/ffmpeg';
    try {
      await expect(
        withMp3MetadataExport('/tmp/input.mp3', { title: 'Study Text' }, async () => undefined),
      ).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = previous;
    }
  });

  it.skipIf(!hasFfmpegAndFfprobe)(
    'remuxes an actual MP3 with neutral ESL Pipeline artist tag while preserving audio stream',
    async () => {
      const fixtureWav = resolve(__dirname, '../../learner-handout/public/fixture-tone.wav');
      const dir = await mkdtemp(join(tmpdir(), 'esl-mp3-metadata-test-'));
      const sourceMp3 = join(dir, 'source.mp3');
      const ffmpegCmd = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';

      try {
        execFileSync(
          ffmpegCmd,
          ['-y', '-i', fixtureWav, '-c:a', 'libmp3lame', '-b:a', '64k', sourceMp3],
          { stdio: 'ignore' },
        );

        const sourceProbe = JSON.parse(
          execFileSync(
            'ffprobe',
            ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', sourceMp3],
            { encoding: 'utf8' },
          ),
        );

        await withMp3MetadataExport(
          sourceMp3,
          {
            title: 'Updating Old Goals - Study Text',
            artist: 'ESL Pipeline',
          },
          async (exportPath) => {
            const exportedProbe = JSON.parse(
              execFileSync(
                'ffprobe',
                [
                  '-v',
                  'quiet',
                  '-print_format',
                  'json',
                  '-show_format',
                  '-show_streams',
                  exportPath,
                ],
                { encoding: 'utf8' },
              ),
            );

            expect(exportedProbe.format.tags).toMatchObject({
              title: 'Updating Old Goals - Study Text',
              artist: 'ESL Pipeline',
            });
            expect(exportedProbe.streams[0].codec_name).toBe('mp3');
            expect(exportedProbe.streams[0].sample_rate).toBe(sourceProbe.streams[0].sample_rate);
            expect(exportedProbe.format.duration).toBe(sourceProbe.format.duration);
          },
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
