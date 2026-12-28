# Provider review for fanoutJS 1.1.6

This historical survey is retained for context. For 2.0.0 revision 4, see the [current provider guide](provider-guide.md) for routing constraints, health probes, [SafeSearch Off](provider-guide.md#safesearch) and preview checks. The survey records adapter coverage. Test current availability separately because challenges, rate limits and client-rendered search pages can prevent retrieval. A healthy endpoint can still return stale links.

The table covers all 249 names supplied for this review. I checked them against the [SearXNG engine settings](https://github.com/searxng/searxng/blob/master/searx/settings.yml) and [engine documentation](https://docs.searxng.org/user/configured_engines.html) on December 27, 2026. Upstream availability changes over time. This comparison covers configuration and scope. A listed engine can still require credentials or fail at runtime.

- **Native** identifies a fanoutJS adapter. Related adapters cover a similar service or search mode. Several names can use one adapter.
- **Optional API** requires separately configured credentials. A Brave HTML result does not consume the Brave API budget.
- **Web bridge** and **Image bridge** are candidates for a trusted SearXNG deployment with JSON enabled. Test the actual names on the chosen instance before enabling them. This library does not probe public instances or enable all of these services.
- **Specialized only** keeps category-specific sources out of the adaptive general and image paths. Translation, reverse-image search, torrents, media streams, maps and private indexes often need different input, output or privacy policies.
- **Check instance** means I could not confirm an active configuration block under the supplied name. Where the settings use a related name, the table gives that name. Inactive or disabled entries require operator configuration before use. Credential fields are a best-effort indication of settings in the upstream file. Local deployments can differ.

Use [the provider guide](provider-guide.md) to set up the optional providers and run a live benchmark.

| # | Requested name | Scope | SearXNG settings snapshot | fanoutJS decision |
|---:|---|---|---|---|
| 1 | searchmysite | Web & reference | disabled | Web bridge |
| 2 | wiby | Web & reference | disabled | Native `wiby` |
| 3 | openlibrary | Web & reference | disabled | Native `openlibrary` |
| 4 | currency | Web & reference | listed | Web bridge |
| 5 | dictzone | Web & reference | listed | Web bridge |
| 6 | lingva | Web & reference | listed | Web bridge |
| 7 | mozhi | Web & reference | disabled | Web bridge |
| 8 | mymemory translated | Web & reference | listed | Web bridge |
| 9 | bing | Web & reference | disabled | Native `bing` |
| 10 | brave | Web & reference | disabled | Native `brave` |
| 11 | duckduckgo | Web & reference | listed | Native `duckduckgo_extra` (related) |
| 12 | google | Web & reference | disabled | Native `google` |
| 13 | google cse | Web & reference | listed | Web bridge |
| 14 | qwant | Web & reference | disabled | Native `qwant` |
| 15 | yahoo | Web & reference | disabled | Native `yahoo` |
| 16 | seznam | Web & reference | disabled | Web bridge |
| 17 | naver | Web & reference | disabled | Web bridge |
| 18 | wikibooks | Web & reference | disabled | Native `wikibooks` |
| 19 | wikiquote | Web & reference | disabled | Native `wikiquote` |
| 20 | wikisource | Web & reference | disabled | Native `wikisource` |
| 21 | wikispecies | Web & reference | disabled | Native `wikispecies` |
| 22 | wikiversity | Web & reference | disabled | Native `wikiversity` |
| 23 | wikivoyage | Web & reference | disabled | Native `wikivoyage` |
| 24 | boardreader | Web & reference | disabled | Web bridge |
| 25 | crowdview | Web & reference | disabled | Web bridge |
| 26 | ddg definitions | Web & reference | disabled | Native `duckduckgo` (related) |
| 27 | duckduckgo web | Web & reference | disabled | Native `duckduckgo_extra` (related) |
| 28 | encyclosearch | Web & reference | disabled | Web bridge |
| 29 | fastbot | Web & reference | disabled | Web bridge |
| 30 | fireball | Web & reference | disabled | Web bridge |
| 31 | fynd | Web & reference | disabled | Web bridge |
| 32 | gabanza | Web & reference | disabled | Web bridge |
| 33 | gmx | Web & reference | disabled | Web bridge |
| 34 | keenable | Web & reference | disabled | Web bridge |
| 35 | mwmbl | Web & reference | disabled | Native `mwmbl` |
| 36 | privacywall | Web & reference | disabled | Web bridge |
| 37 | resulthunter | Web & reference | disabled | Web bridge |
| 38 | tineye | Web & reference | disabled | Web bridge |
| 39 | tusksearch | Web & reference | disabled | Web bridge |
| 40 | vuhuv | Web & reference | disabled | Web bridge |
| 41 | wikidata | Web & reference | listed | Native `wikidata` |
| 42 | wikipedia | Web & reference | listed | Native `wikipedia` |
| 43 | wolframalpha | Web & reference | disabled | Web bridge |
| 44 | yacy | Web & reference | disabled | Web bridge |
| 45 | yandex | Web & reference | disabled | Native `yandex` |
| 46 | yep | Web & reference | disabled | Web bridge |
| 47 | zapmeta | Web & reference | disabled | Web bridge |
| 48 | searchch | Web & reference | disabled | Web bridge |
| 49 | bpb | Web & reference | disabled | Web bridge |
| 50 | reloado | Web & reference | disabled | Web bridge |
| 51 | wikimini | Web & reference | disabled | Web bridge |
| 52 | abcnyheter | Web & reference | disabled | Web bridge |
| 53 | 360search | Web & reference | disabled | Web bridge |
| 54 | baidu | Web & reference | disabled | Web bridge |
| 55 | quark | Web & reference | disabled | Web bridge |
| 56 | sogou | Web & reference | disabled | Web bridge |
| 57 | startpage | Web & reference | inactive | Native `startpage` |
| 58 | mojeek | Web & reference | inactive | Native `mojeek` |
| 59 | marginalia | Web & reference | inactive | Native `marginalia` |
| 60 | kagi | Web & reference | verify name or instance | Check instance |
| 61 | exa | Web & reference | `exaapi` · inactive · credential field | Optional API `exa` |
| 62 | jina | Web & reference | inactive · credential field | Web bridge |
| 63 | parallel | Web & reference | `parallelapi` · inactive · credential field | Web bridge |
| 64 | devicons | Icons | disabled | Specialized only |
| 65 | flaticon | Icons | disabled | Specialized only |
| 66 | iconify | Icons | disabled | Specialized only |
| 67 | lucide | Icons | disabled | Specialized only |
| 68 | material icons | Icons | disabled | Specialized only |
| 69 | selfhst icons | Icons | disabled | Specialized only |
| 70 | uxwing | Icons | disabled | Specialized only |
| 71 | bing images | Images | listed | Native `bing_images` |
| 72 | brave.images | Images | listed | Optional API `brave_api_images` |
| 73 | google cse images | Images | listed | Image bridge |
| 74 | google images | Images | disabled | Native `google_images` |
| 75 | qwant images | Images | disabled | Native `qwant_images` |
| 76 | artic | Images | disabled | Native `artic` |
| 77 | artstation | Images | disabled | Image bridge |
| 78 | duckduckgo images | Images | listed | Image bridge |
| 79 | findfiles images | Images | disabled | Image bridge |
| 80 | findthatmeme | Images | disabled | Image bridge |
| 81 | flickr | Images | disabled | Image bridge |
| 82 | frinkiac | Images | disabled | Image bridge |
| 83 | giphy | Images | disabled | Image bridge |
| 84 | imgur | Images | disabled | Image bridge |
| 85 | ipernity | Images | disabled | Image bridge |
| 86 | openverse | Images | disabled | Native `openverse` |
| 87 | pinterest | Images | listed | Image bridge |
| 88 | privacywall images | Images | disabled | Image bridge |
| 89 | public domain image archive | Images | disabled | Image bridge |
| 90 | resulthunter images | Images | disabled | Image bridge |
| 91 | sogou images | Images | disabled | Image bridge |
| 92 | tusksearch images | Images | disabled | Image bridge |
| 93 | vuhuv images | Images | disabled | Image bridge |
| 94 | wikicommons.images | Images | listed | Native `wikicommons_images` |
| 95 | yacy images | Images | disabled | Image bridge |
| 96 | yandex images | Images | disabled | Image bridge |
| 97 | naver images | Images | disabled | Image bridge |
| 98 | baidu images | Images | disabled | Image bridge |
| 99 | quark images | Images | disabled | Image bridge |
| 100 | 500px | Images | listed | Image bridge |
| 101 | unsplash | Images | listed | Native `unsplash` |
| 102 | wallhaven | Images | inactive | Image bridge |
| 103 | bing videos | Video | listed | Specialized only |
| 104 | brave.videos | Video | listed | Specialized only |
| 105 | google videos | Video | listed | Specialized only |
| 106 | qwant videos | Video | disabled | Specialized only |
| 107 | 360search videos | Video | disabled | Specialized only |
| 108 | bilibili | Video | disabled | Specialized only |
| 109 | bitchute | Video | disabled | Specialized only |
| 110 | dailymotion | Video | listed | Specialized only |
| 111 | duckduckgo videos | Video | listed | Specialized only |
| 112 | findfiles videos | Video | disabled | Specialized only |
| 113 | fireball videos | Video | disabled | Specialized only |
| 114 | google play movies | Video | disabled | Specialized only |
| 115 | media.ccc.de | Video | disabled | Specialized only |
| 116 | odysee | Video | disabled | Specialized only |
| 117 | peertube | Video | disabled | Native `peertube` |
| 118 | pixabay videos | Video | disabled | Specialized only |
| 119 | privacywall videos | Video | disabled | Specialized only |
| 120 | rumble | Video | disabled | Specialized only |
| 121 | sepiasearch | Video | listed | Specialized only |
| 122 | tusksearch videos | Video | disabled | Specialized only |
| 123 | vimeo | Video | listed | Native `vimeo` |
| 124 | vuhuv videos | Video | disabled | Specialized only |
| 125 | wikicommons.videos | Video | listed | Specialized only |
| 126 | youtube | Video | listed | Native `youtube_noapi` (related) |
| 127 | piped | Video | inactive | Specialized only |
| 128 | mediathekviewweb | Video | disabled | Specialized only |
| 129 | ina | Video | disabled | Specialized only |
| 130 | niconico | Video | disabled | Specialized only |
| 131 | naver videos | Video | disabled | Specialized only |
| 132 | acfun | Video | disabled | Specialized only |
| 133 | iqiyi | Video | disabled | Specialized only |
| 134 | sogou videos | Video | disabled | Specialized only |
| 135 | wikinews | News | listed | Native `wikinews` |
| 136 | bing news | News | listed | Native `bing_news` |
| 137 | brave.news | News | listed | Specialized only |
| 138 | duckduckgo news | News | listed | Specialized only |
| 139 | fireball news | News | disabled | Specialized only |
| 140 | google news | News | listed | Native `google_news` |
| 141 | qwant news | News | disabled | Specialized only |
| 142 | reuters | News | listed | Specialized only |
| 143 | tusksearch news | News | disabled | Specialized only |
| 144 | tagesschau | News | disabled | Specialized only |
| 145 | ansa | News | disabled | Specialized only |
| 146 | il post | News | disabled | Specialized only |
| 147 | naver news | News | disabled | Specialized only |
| 148 | sogou wechat | News | disabled | Specialized only |
| 149 | apple maps | Maps | disabled | Specialized only |
| 150 | openstreetmap | Maps | listed | Native `openstreetmap` |
| 151 | photon | Maps | listed | Specialized only |
| 152 | genius | Audio | listed | Specialized only |
| 153 | radio browser | Audio | listed | Specialized only |
| 154 | bandcamp | Audio | listed | Specialized only |
| 155 | deezer | Audio | disabled | Specialized only |
| 156 | findfiles music | Audio | disabled | Specialized only |
| 157 | mixcloud | Audio | listed | Specialized only |
| 158 | soundcloud | Audio | listed | Specialized only |
| 159 | wikicommons.audio | Audio | listed | Specialized only |
| 160 | yandex music | Audio | disabled | Specialized only |
| 161 | apk mirror | Developer & apps | disabled | Specialized only |
| 162 | apple app store | Developer & apps | disabled | Specialized only |
| 163 | fdroid | Developer & apps | disabled | Specialized only |
| 164 | google play apps | Developer & apps | disabled | Specialized only |
| 165 | alpine linux packages | Developer & apps | disabled | Specialized only |
| 166 | arch linux wiki | Developer & apps | listed | Native `archlinux` (related) |
| 167 | crates.io | Developer & apps | disabled | Native `crates` |
| 168 | docker hub | Developer & apps | listed | Native `docker_hub` |
| 169 | gentoo | Developer & apps | listed | Specialized only |
| 170 | gitlab | Developer & apps | disabled | Native `gitlab` |
| 171 | github | Developer & apps | listed | Native `github` |
| 172 | github code | Developer & apps | inactive | Specialized only |
| 173 | gitea | Developer & apps | `gitea.com` · disabled | Specialized only |
| 174 | sourcehut | Developer & apps | disabled | Specialized only |
| 175 | codeberg | Developer & apps | disabled | Specialized only |
| 176 | bitbucket | Developer & apps | disabled | Specialized only |
| 177 | hackernews | Developer & apps | disabled | Native `hackernews` |
| 178 | huggingface | Developer & apps | disabled | Specialized only |
| 179 | huggingface datasets | Developer & apps | disabled | Specialized only |
| 180 | huggingface spaces | Developer & apps | disabled | Specialized only |
| 181 | hex | Developer & apps | disabled | Specialized only |
| 182 | hoogle | Developer & apps | listed | Specialized only |
| 183 | lib.rs | Developer & apps | disabled | Specialized only |
| 184 | lobsters | Developer & apps | verify name or instance | Check instance |
| 185 | mdn | Developer & apps | listed | Native `mdn` |
| 186 | metacpan | Developer & apps | disabled | Specialized only |
| 187 | npm | Developer & apps | disabled | Native `npm` |
| 188 | nixos wiki | Developer & apps | disabled | Specialized only |
| 189 | packagist | Developer & apps | disabled | Specialized only |
| 190 | pkg.go.dev | Developer & apps | disabled | Specialized only |
| 191 | pub.dev | Developer & apps | disabled | Specialized only |
| 192 | pypi | Developer & apps | listed | Native `pypi` |
| 193 | repology | Developer & apps | inactive | Specialized only |
| 194 | rubygems | Developer & apps | disabled | Specialized only |
| 195 | searchcode code | Developer & apps | verify name or instance | Check instance |
| 196 | stackoverflow | Developer & apps | listed | Native `stackoverflow` |
| 197 | superuser | Developer & apps | listed | Specialized only |
| 198 | askubuntu | Developer & apps | listed | Specialized only |
| 199 | stackexchange | Developer & apps | verify name or instance | Native `stackexchange` |
| 200 | voidlinux | Developer & apps | disabled | Specialized only |
| 201 | wordnik | Reference | listed | Specialized only |
| 202 | wttr.in | Weather | listed | Specialized only |
| 203 | arxiv | Research | listed | Native `arxiv` |
| 204 | astrophysics data system | Research | inactive · credential field | Specialized only |
| 205 | base | Research | verify name or instance | Check instance |
| 206 | core | Research | `core.ac.uk` · inactive · credential field | Specialized only |
| 207 | crossref | Research | disabled | Native `crossref` |
| 208 | europe pmc | Research | `europepmc` · listed | Native `europe_pmc` |
| 209 | google scholar | Research | listed | Specialized only |
| 210 | internet archive scholar | Research | verify name or instance | Check instance |
| 211 | openairepublications | Research | listed | Specialized only |
| 212 | openalex | Research | disabled | Native `openalex` |
| 213 | pdbe | Research | listed | Specialized only |
| 214 | pubmed | Research | listed | Native `pubmed` |
| 215 | semantic scholar | Research | listed | Specialized only |
| 216 | springer nature | Research | inactive · credential field | Specialized only |
| 217 | z-library | Files | inactive | Specialized only |
| 218 | annas archive | Files | disabled | Specialized only |
| 219 | 1337x | Files | disabled | Specialized only |
| 220 | bt4g | Files | listed | Specialized only |
| 221 | btdigg | Files | disabled | Specialized only |
| 222 | findfiles | Files | disabled | Specialized only |
| 223 | kickass | Files | listed | Specialized only |
| 224 | nyaa | Files | disabled | Specialized only |
| 225 | piratebay | Files | listed | Specialized only |
| 226 | solidtorrents | Files | listed | Specialized only |
| 227 | tokyotoshokan | Files | disabled | Specialized only |
| 228 | torznab | Files | `Torznab EZTV` · inactive | Specialized only |
| 229 | yts | Files | verify name or instance | Check instance |
| 230 | lemmy communities | Specialized | listed | Specialized only |
| 231 | lemmy posts | Specialized | listed | Specialized only |
| 232 | lemmy users | Specialized | listed | Specialized only |
| 233 | mastodon hashtags | Specialized | listed | Specialized only |
| 234 | mastodon users | Specialized | listed | Specialized only |
| 235 | matrix rooms search | Specialized | verify name or instance | Check instance |
| 236 | reddit | Specialized | verify name or instance | Native `reddit` |
| 237 | tootfinder | Specialized | listed | Specialized only |
| 238 | geizhals | Specialized | disabled | Specialized only |
| 239 | imdb | Specialized | disabled | Specialized only |
| 240 | moviepilot | Specialized | disabled | Specialized only |
| 241 | rottentomatoes | Specialized | disabled | Specialized only |
| 242 | tmdb | Specialized | disabled | Specialized only |
| 243 | trakt | Specialized | verify name or instance | Check instance |
| 244 | etymonline | Specialized | listed | Specialized only |
| 245 | wiktionary | Specialized | listed | Native `wiktionary` |
| 246 | weather | Specialized | `duckduckgo weather` · disabled | Specialized only |
| 247 | openmeteo | Specialized | disabled | Specialized only |
| 248 | recoll | Specialized | verify name or instance | Check instance |
| 249 | tube archivist | Specialized | verify name or instance | Check instance |
