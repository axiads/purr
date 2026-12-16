# Third-party logos

purr shows provider and engine marks on the connection wizard tiles and on the
Connections cards, only to identify which service or engine a connection talks
to. purr is not affiliated with, sponsored or endorsed by any of them. Settings >
About carries the line: "OpenAI, Claude/Anthropic, DeepSeek, OpenRouter and the
other product names are trademarks of their owners; purr is not affiliated."

How the files were handled (2026-12-16): each SVG was downloaded from the source
below into a fresh empty scratch directory, treated as untrusted data and
inspected, then reduced by a whitelist sanitizer to plain geometry (svg, g, path,
rect, circle, ellipse, polygon, plus a local linearGradient where the official mark
has one). Dropped everywhere: metadata (Strata's C2PA manifest), title, style
attributes that only repeated the fill attributes, clipPath, filter groups and
`use` elements. No file had a script, foreignObject, external href or event
attribute. The shapes and colours are the official ones, never redrawn; the marks
live inline in `src/renderer/src/providerLogos.ts` (no runtime dependency, no
network at runtime). "Mono" means the single-colour mark drawn with `currentColor`
in the theme's text colour, as the brand allows; "colour" means the official
colours as shipped.

Each mark is used only to identify the provider or engine a connection talks to. All product names, logos and brands are property of their respective owners; purr is not affiliated with, sponsored or endorsed by any of them. If you represent one of these brands and want a mark changed or removed, write to office@axiads.com.

| Provider | Mark | Source | Rendering |
| --- | --- | --- | --- |
| OpenAI | official Blossom | https://openai.com/brand/ (the kit's OpenAI-logos.zip, https://assets.ctfassets.net/kftzwdyauwt9/1HZOG40P2AQ264b9J2jklX/c16adce3ceff2f2c98669a1c5e100dd9/OpenAI-logos.zip, file SVGs/OAI_OpenAI-Blossom_Black.svg) | mono (the kit ships the Blossom in Black and White only; drawn in the theme's text colour) |
| Claude (Anthropic) | official Claude Spark | Anthropic press kit, https://www.anthropic.com/press-kit (linked as 'Download press kit' from https://www.anthropic.com/news; served as https://assets.claude.com/ae59ca4ca194dac9c9dc3bc78c5829468cb0e8af.zip), file Anthropic logos/Claude logos/3 Claude Spark/SVG/Claude Spark - Clay.svg | colour (the kit ships the Spark in Clay #D97757 only; kept unmodified) |
| DeepSeek | Simple Icons mark (the whale) | https://github.com/simple-icons/simple-icons/blob/develop/icons/deepseek.svg (Simple Icons source: https://www.deepseek.com) | mono |
| OpenRouter | official glyph, Grape | https://openrouter.ai/brand/logos/transparent/glyph/svg/glyph-grape.svg (kit page https://openrouter.ai/brand) | colour (#7624F4) |
| Ollama | official logo | https://github.com/jmorganca/ollama/files/14018428/logo.svg.zip, attached by Ollama's co-founder (mchiang0610, Ollama org member) in https://github.com/ollama/ollama/issues/2152#issuecomment-1905286922 for a third-party app's model picker; the same file is Simple Icons' source | mono (the official mark is single-colour black) |
| LM Studio | official app icon, colour | https://lmstudio.ai/assets/marketing/brand/download/logos/lm-studio-icon-color.svg (kit page https://lmstudio.ai/brand) | colour |
| llama.cpp (ggml) | official Llama icon | https://github.com/ggml-org/llama-brand/blob/master/logo/svg/icon/icon-light.svg | mono |
| vLLM | official compact logo | https://github.com/vllm-project/media-kit/blob/main/vLLM-Logo.svg | colour (#fdb515, #30a2ff, #d9d9d9) |
| Strata | official mark, dark and light variants | https://github.com/Niko1221/Strata/blob/main/app/host/public/brand/strata-mark-dark.svg and strata-mark-light.svg | colour |
| Basalt | official mark | https://github.com/jesdga95/basalt/blob/main/assets/basalt-mark.svg | colour |
| Other OpenAI-compatible server | neutral glyph | purr's own | glyph |
