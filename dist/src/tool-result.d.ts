export declare function jsonResult<T>(details: T): {
    content: {
        type: "text";
        text: string;
    }[];
    details: T;
};
