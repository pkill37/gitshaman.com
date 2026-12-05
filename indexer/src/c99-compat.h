#ifndef GITSHAMAN_C99_COMPAT_H
#define GITSHAMAN_C99_COMPAT_H
/* The upstream C++ grammar scanner uses C11's static_assert inside a function.
 * Supply an equivalent compile-time size check when compiling it as C99. */
#if !defined(__STDC_VERSION__) || __STDC_VERSION__ < 201112L
#define static_assert(condition, message) ((void)sizeof(char[(condition) ? 1 : -1]))
#endif
#endif
