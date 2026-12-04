/** Loggie's v1 Markdown is persisted source data, never instructions. */
type Meeting = {
    text: string;
    key?: string;
    hash?: string;
    sequence?: number;
    complete: boolean;
};
export declare function projectLoggieMessage(text: string, accountId?: string): Meeting | undefined;
/** Index speaker spans and revision annotations once for the Loggie document, in source coordinates. */
export declare function indexMeetingPassages(content: string): {
    annotation(position: number): string | undefined;
    speaker(position: number, end?: number): {
        header: string;
        start: number;
        message: {
            start: number;
            end: number;
        };
        turn: {
            start: number;
            end: number;
        };
    } | undefined;
};
export {};
