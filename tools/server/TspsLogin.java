// Local R3 startup: mute the disposable profile, optionally log in and time frames.
import com.jagex.oldscape.client.Preferences;
import com.jagex.oldscape.client.VolumeControl;
import com.jagex.oldscape.protocol.WorldEntityInteractionPolicy;
import java.awt.EventQueue;
import java.awt.KeyboardFocusManager;
import java.awt.event.KeyEvent;
import java.util.Arrays;
import java.util.Locale;
import java.util.UUID;
import net.runelite.api.Client;
import net.runelite.api.GameState;
import net.runelite.api.events.GameTick;
import net.runelite.api.events.PostClientTick;
import net.runelite.client.RuneLite;
import net.runelite.client.eventbus.EventBus;
import net.runelite.client.eventbus.Subscribe;
import net.runelite.client.ui.DrawManager;

public final class TspsLogin {
    private final Client client;
    private final boolean auto = Boolean.getBoolean("tsps.login");
    private int gameTicks;
    private int lastScreen = -1;
    private boolean submitted;

    private TspsLogin(Client client) {
        this.client = client;
    }

    // Deliver Enter to this canvas only, even when another app has keyboard focus.
    private void enter() {
        var canvas = client.getCanvas();
        EventQueue.invokeLater(() -> {
            var manager = KeyboardFocusManager.getCurrentKeyboardFocusManager();
            for (int id : new int[]{KeyEvent.KEY_PRESSED, KeyEvent.KEY_RELEASED}) {
                manager.redispatchEvent(canvas, new KeyEvent(canvas, id, System.currentTimeMillis(),
                    0, KeyEvent.VK_ENTER, '\n'));
            }
        });
    }

    // Login scripts restore the channel levels after reading preferences.dat.
    // Stop applying startup settings once the first game updates have arrived.
    private void mute() {
        Preferences prefs = (Preferences) client.getPreferences();
        if (prefs.getMusicVolume() != 0) {
            prefs.setMusicVolume(0);
            client.setMusicVolume(0);
        }
        if (prefs.getSoundEffectVolume() != 0) {
            prefs.setSoundEffectsVolume(0);
            VolumeControl.updateSoundEffectVolume();
        }
        if (prefs.getAreaSoundEffectVolume() != 0) {
            Preferences.setAreaSoundEffectsVolume(prefs, 0, (byte) 101);
            VolumeControl.updateAreaSoundVolume();
        }
    }

    @Subscribe
    public void onGameTick(GameTick tick) {
        if (gameTicks >= 2 || client.getGameState() != GameState.LOGGED_IN) return;
        mute();
        if (++gameTicks == 2) {
            var mixer = WorldEntityInteractionPolicy.volumeControl;
            R3Main.note("muted", ((Preferences) client.getPreferences()).isTitleMusicDisabled()
                && mixer.getMusicVolumeInternal() == 0 && mixer.getSoundEffectVolume() == 0
                && mixer.getAreaSoundEffectVolume() == 0);
        }
    }

    @Subscribe
    public void onPostClientTick(PostClientTick tick) {
        if (client.getGameState() != GameState.LOGIN_SCREEN) return;
        if (!auto || submitted) return;
        if (client.getWorld() != 1 || !R3Main.HOST.equals(client.getWorldHost())) return;
        int screen = client.getLoginIndex();
        if (screen == lastScreen) return;
        lastScreen = screen;
        mute();
        R3Main.note("loginScreen", screen);
        switch (screen) {
            case 0, 38 -> enter(); // Existing User, then Continue on the migration notice
            case 2 -> {
                submitted = true;
                // The ninth UUID character is a hyphen, which TSPS rejects.
                client.setUsername("bp" + UUID.randomUUID().toString().replace("-", "").substring(0, 10));
                client.setPassword(UUID.randomUUID().toString().replace("-", "").substring(0, 20));
                if (client.getCurrentLoginField() == 0) enter(); // Advance to password
                enter(); // Submit through the normal login handler
                R3Main.note("localLoginSubmitted", true);
            }
        }
    }

    private static final class Frames implements Runnable {
        private final Client client;
        private final long[] intervals = new long[60000];
        private long start, previous;
        private int count;
        private boolean done;

        Frames(Client client) { this.client = client; }

        public void run() {
            if (done) return;
            if (client.getGameState() != GameState.LOGGED_IN) {
                start = previous = count = 0;
                return;
            }
            long now = System.nanoTime();
            if (start == 0) start = now;
            if (now - start < 15_000_000_000L) return;
            if (previous != 0) intervals[count++] = now - previous;
            previous = now;
            if (count == 0 || (now - start < 45_000_000_000L && count < intervals.length)) return;
            done = true;
            Arrays.sort(intervals, 0, count);
            double mean = Arrays.stream(intervals, 0, count).average().orElseThrow() / 1e6;
            R3Main.note("frames", String.format(Locale.ROOT,
                "%dx%d gpu=%s n=%d fps=%.2f mean=%.3f p50=%.3f p95=%.3f p99=%.3f max=%.3f ms",
                client.getCanvasWidth(), client.getCanvasHeight(), client.isGpu(), count, 1000 / mean,
                mean, intervals[count / 2] / 1e6, intervals[count * 95 / 100] / 1e6,
                intervals[count * 99 / 100] / 1e6, intervals[count - 1] / 1e6));
        }
    }

    public static void main(String[] args) throws Exception {
        R3Main.main(args);
        var injector = RuneLite.getInjector();
        var client = injector.getInstance(Client.class);
        injector.getInstance(EventBus.class).register(new TspsLogin(client));
        if (Boolean.getBoolean("tsps.benchmark")) {
            injector.getInstance(DrawManager.class).registerEveryFrameListener(new Frames(client));
        }
    }
}
