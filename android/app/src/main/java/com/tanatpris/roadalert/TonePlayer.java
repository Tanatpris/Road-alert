package com.tanatpris.roadalert;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Synthesizes clean automotive chimes & alert beeps directly to PCM 16-bit audio.
 * Ducks navigation/music briefly (AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) without pausing playback.
 */
public final class TonePlayer {
    private static final int SAMPLE_RATE = 44100;

    private final AudioManager audioManager;
    private final AudioAttributes audioAttrs;
    private final AudioFocusRequest focusReq;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static final class Note {
        final double freq;
        final double startSec;
        final double durSec;
        final double gain;
        final boolean triangle;

        Note(double freq, double startSec, double durSec, double gain, boolean triangle) {
            this.freq = freq;
            this.startSec = startSec;
            this.durSec = durSec;
            this.gain = gain;
            this.triangle = triangle;
        }
    }

    public TonePlayer(Context context) {
        this.audioManager = (AudioManager) context.getApplicationContext().getSystemService(Context.AUDIO_SERVICE);
        this.audioAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
        this.focusReq = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(this.audioAttrs)
                .setAcceptsDelayedFocusGain(false)
                .build();
    }

    /** Stage 1 (Approaching limit): single soft bell chime */
    public void playChime() {
        playNotes(true,
                new Note(1318.5, 0.0, 0.75, 0.28, false),
                new Note(2637.0, 0.0, 0.35, 0.06, false)
        );
    }

    /** Stage 2 (Exceeding limit): clear automotive beeps, no voice */
    public void playOver(boolean repeat) {
        if (repeat) {
            playNotes(true,
                    new Note(1046.5, 0.00, 0.16, 0.50, true),
                    new Note(2093.0, 0.00, 0.12, 0.12, false),
                    new Note(880.0, 0.22, 0.18, 0.50, true),
                    new Note(1760.0, 0.22, 0.12, 0.12, false)
            );
        } else {
            playNotes(true,
                    new Note(1046.5, 0.00, 0.16, 0.52, true),
                    new Note(2093.0, 0.00, 0.12, 0.12, false),
                    new Note(1046.5, 0.20, 0.16, 0.52, true),
                    new Note(2093.0, 0.20, 0.12, 0.12, false),
                    new Note(1318.5, 0.40, 0.20, 0.56, true),
                    new Note(2637.0, 0.40, 0.14, 0.14, false)
            );
        }
    }

    /** Subtle UI tap confirmation */
    public void playClick() {
        playNotes(false, new Note(660.0, 0.0, 0.055, 0.20, false));
    }

    private void playNotes(final boolean duckAudio, final Note... notes) {
        if (executor.isShutdown()) return;
        executor.execute(() -> {
            double totalSec = 0.05;
            for (Note n : notes) {
                totalSec = Math.max(totalSec, n.startSec + n.durSec + 0.03);
            }
            int totalSamples = Math.max(512, (int) Math.ceil(totalSec * SAMPLE_RATE));
            float[] mix = new float[totalSamples];

            for (Note n : notes) {
                int iStart = (int) (n.startSec * SAMPLE_RATE);
                int len = (int) (n.durSec * SAMPLE_RATE);
                int attackSamples = Math.max(1, (int) (0.015 * SAMPLE_RATE));
                // Exponential decay matching Web Audio exponentialRampToValueAtTime(..., 0.0001)
                double decayRate = Math.log(0.0001 / Math.max(0.001, n.gain)) / Math.max(1, len - attackSamples);
                double phase = 0.0;
                double phaseStep = n.freq / SAMPLE_RATE;

                for (int i = 0; i < len && (iStart + i) < totalSamples; i++) {
                    double env;
                    if (i < attackSamples) {
                        env = n.gain * ((double) i / attackSamples);
                    } else {
                        env = n.gain * Math.exp(decayRate * (i - attackSamples));
                    }
                    double wave;
                    if (n.triangle) {
                        double p = phase - Math.floor(phase);
                        wave = 4.0 * Math.abs(p - 0.5) - 1.0;
                    } else {
                        wave = Math.sin(2.0 * Math.PI * phase);
                    }
                    mix[iStart + i] += (float) (wave * env);
                    phase += phaseStep;
                }
            }

            short[] pcm = new short[totalSamples];
            for (int i = 0; i < totalSamples; i++) {
                float s = Math.max(-1.0f, Math.min(1.0f, mix[i]));
                pcm[i] = (short) (s * 32760);
            }

            if (duckAudio && audioManager != null) {
                try { audioManager.requestAudioFocus(focusReq); } catch (Exception ignored) {}
            }

            AudioTrack track = null;
            try {
                track = new AudioTrack.Builder()
                        .setAudioAttributes(audioAttrs)
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(SAMPLE_RATE)
                                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                                .build())
                        .setBufferSizeInBytes(pcm.length * 2)
                        .setTransferMode(AudioTrack.MODE_STATIC)
                        .build();
                track.write(pcm, 0, pcm.length);
                track.play();
                Thread.sleep((long) (totalSec * 1000L) + 60L);
            } catch (Exception ignored) {
            } finally {
                if (track != null) {
                    try { track.stop(); } catch (Exception ignored) {}
                    try { track.release(); } catch (Exception ignored) {}
                }
                if (duckAudio && audioManager != null) {
                    try { audioManager.abandonAudioFocusRequest(focusReq); } catch (Exception ignored) {}
                }
            }
        });
    }

    public void shutdown() {
        executor.shutdownNow();
    }
}
