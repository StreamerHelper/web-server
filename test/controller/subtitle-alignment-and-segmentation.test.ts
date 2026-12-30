import { detectSpeechWindowsFromPcm16k } from '../../src/service/asr-transcriber';
import {
  formatTranscriptMessages,
  sanitizeSubtitleText,
  splitSubtitleIntoTimedCues,
  SUBTITLE_BURN_IN_FORCE_STYLE,
} from '../../src/utils/transcript-format';
import { TranscriptType } from '../../src/interface/data';

function makePcm16k(
  totalMs: number,
  bursts: Array<{ startMs: number; endMs: number; amp: number; freqHz?: number }>,
  noiseAmp = 6
): Buffer {
  const sampleRate = 16_000;
  const totalSamples = Math.floor((totalMs * sampleRate) / 1000);
  const buf = Buffer.alloc(totalSamples * 2);
  let seed = 1234567;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };

  for (let i = 0; i < totalSamples; i++) {
    const tMs = (i / sampleRate) * 1000;
    let val = rand() * noiseAmp;
    for (const b of bursts) {
      if (tMs >= b.startMs && tMs < b.endMs) {
        const f = b.freqHz ?? 1100;
        val += Math.sin((2 * Math.PI * f * i) / sampleRate) * b.amp;
      }
    }
    const clamped = Math.max(-32767, Math.min(32767, Math.round(val)));
    buf.writeInt16LE(clamped, i * 2);
  }
  return buf;
}

describe('Subtitle placeholder filtering, VAD speech alignment, short-cue splitting & HUD clearance', () => {
  it('filters all silent/non-speech placeholders while keeping real speech and stripping inline noise tags', () => {
    for (const bad of [
      '',
      '   ',
      '（无语音内容）',
      '(无语音内容)',
      '（无语音）',
      '（无说话内容）',
      '无人说话',
      '（静音）',
      '（背景音乐）',
      '（游戏音效）',
      '（笑声）',
      '```\n\n```',
      '。',
      '“”',
      '""',
      '\uE611',
    ]) {
      expect(sanitizeSubtitleText(bad)).toBe('');
    }

    expect(sanitizeSubtitleText('先被防御塔打是什么意思啊？')).toBe(
      '先被防御塔打是什么意思啊？'
    );
    expect(sanitizeSubtitleText('Triple kill.')).toBe('Triple kill.');
    expect(sanitizeSubtitleText('这波太秀了（笑声）真的猛')).toBe(
      '这波太秀了 真的猛'
    );
  });

  it('splits long run-on streamer paragraphs into short rhythmic single-line cues and drops silent cues in SRT', () => {
    const longWall =
      '这弹幕，兄弟们你们喊我出盾弓我没死啊，我不出盾弓我死了呀，还好你们喊我喊我出盾弓啊，这盾弓立大功啊。';
    const cues = splitSubtitleIntoTimedCues([
      { startMs: 10_000, endMs: 11_000, text: '（无语音内容）' },
      { startMs: 11_000, endMs: 17_500, text: longWall },
    ]);

    expect(cues.length).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i]!;
      expect(c.text).not.toContain('无语音');
      expect([...c.text].length).toBeLessThanOrEqual(18);
      expect(c.endMs).toBeGreaterThan(c.startMs);
      if (i > 0) {
        expect(c.startMs).toBeGreaterThanOrEqual(cues[i - 1]!.endMs);
      }
    }

    const exportedSrt = formatTranscriptMessages(
      [
        {
          id: '1',
          timestamp: 0,
          type: TranscriptType.FINAL,
          text: '（无语音内容）',
          confidence: 1,
          language: 'zh-CN',
        },
      ],
      'srt',
      10_000,
      0
    );
    expect(exportedSrt).toBe('');
  });

  it('positions burned-in subtitles cleanly above bottom HUD with tuned font and shadow (MarginV=47, FontSize=15)', () => {
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('MarginV=47');
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('FontSize=15');
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('Outline=0.5');
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('Shadow=0.2');
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('OutlineColour=&H58000000');
    expect(SUBTITLE_BURN_IN_FORCE_STYLE).toContain('WrapStyle=2');
  });

  it('detects exact speech onset in 10s PCM, skips silence, supports quiet mics, and splits >5.4s monologues', () => {
    const silentPcm = makePcm16k(10_000, [], 5);
    expect(detectSpeechWindowsFromPcm16k(silentPcm)).toEqual([]);

    const delayedSpeechPcm = makePcm16k(10_000, [
      { startMs: 4450, endMs: 5850, amp: 4500 },
    ]);
    const delayedWins = detectSpeechWindowsFromPcm16k(delayedSpeechPcm);
    expect(delayedWins).toHaveLength(1);
    expect(delayedWins[0]!.startMs).toBeGreaterThanOrEqual(4200);
    expect(delayedWins[0]!.startMs).toBeLessThanOrEqual(4460);
    expect(
      delayedWins[0]!.startMs + delayedWins[0]!.durationMs
    ).toBeGreaterThanOrEqual(5850);
    expect(
      delayedWins[0]!.startMs + delayedWins[0]!.durationMs
    ).toBeLessThanOrEqual(6200);

    const quietSpeechPcm = makePcm16k(
      10_000,
      [{ startMs: 3200, endMs: 4600, amp: 180 }],
      3
    );
    const quietWins = detectSpeechWindowsFromPcm16k(quietSpeechPcm);
    expect(quietWins).toHaveLength(1);
    expect(quietWins[0]!.startMs).toBeGreaterThanOrEqual(2950);
    expect(quietWins[0]!.startMs).toBeLessThanOrEqual(3250);

    const longSpeechPcm = makePcm16k(10_000, [
      { startMs: 500, endMs: 3950, amp: 4000 },
      { startMs: 3950, endMs: 4100, amp: 350 },
      { startMs: 4100, endMs: 9000, amp: 4000 },
    ]);
    const splitWins = detectSpeechWindowsFromPcm16k(longSpeechPcm);
    expect(splitWins.length).toBeGreaterThanOrEqual(2);
    for (const w of splitWins) {
      expect(w.durationMs).toBeLessThanOrEqual(5500);
    }
  });
});
