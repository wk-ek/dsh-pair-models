# dsh-pair-models v0.8.0 — Two-model supervisor/executor

An independent community release of the `dsh-pair-models` DeepSeek Harness (DSH) plugin. The top-level session model acts as the supervisor; a separately configured executor model can read code, edit files, run commands, search, and read PDFs through workflows.

- Choose the supervisor with DSH's built-in model selector. Choose the executor in the composer's **executor** dropdown or in the plugin settings. The default executor is `deepseek-account / deepseek-flash`.
- The `pair-mode` skill explains delegation, staged work, and stopping rules. Runtime tool guards enforce the role restrictions and prevent delegated executors from recursively delegating. Results depend on the installed DSH version and the available model catalog.
- The composer displays separately accumulated supervisor and executor token usage. Reported usage is not the same as the context-window size or billing; unavailable usage is shown as unavailable.
- Optional inline report registration and handle-based report reading are disabled by default. Report handlers accept inline Markdown or DOCX bytes rather than file-system paths.
- See the [Chinese README](README.md) for the full behavior description and usage notes. The instructions and UI text are primarily in Chinese.

This is a source and asset distribution with no installer script or global configuration. Install only in a matching DSH environment, and review the plugin's commands and permissions before enabling it. This release contains the plugin code unchanged from version 0.8.0, with no `.bak` files, personal paths, credentials, user data, or third-party tools.

## License

This project is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE), with the notice `Copyright (c) 2026 小灰`. The license is not standard MIT: it includes a Claude exclusion. The upstream license text is from [the-shop/mitnc](https://github.com/the-shop/mitnc).
