/* Contract: shared xterm color palette from the app theme. */
export const terminalTheme = () => {
    const css = getComputedStyle(document.documentElement);
    const token = (name) => css.getPropertyValue(name).trim();
    return {
        background: token('--term'),
        foreground: token('--term-ink'),
        cursor: token('--term-cursor'),
        cursorAccent: token('--term'),
        selectionBackground: token('--term-selection'),
        black: token('--term-black'),
        red: token('--term-red'),
        green: token('--term-green'),
        yellow: token('--term-yellow'),
        blue: token('--term-blue'),
        magenta: token('--term-magenta'),
        cyan: token('--term-cyan'),
        white: token('--term-white'),
        brightBlack: token('--term-bright-black'),
        brightRed: token('--term-bright-red'),
        brightGreen: token('--term-bright-green'),
        brightYellow: token('--term-bright-yellow'),
        brightBlue: token('--term-bright-blue'),
        brightMagenta: token('--term-bright-magenta'),
        brightCyan: token('--term-bright-cyan'),
        brightWhite: token('--term-bright-white'),
    };
};
