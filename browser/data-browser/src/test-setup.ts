import { configure } from '@testing-library/react';
import '../../resource-ui/test/setup';

// `waitFor` gives up after one second by default. In CI this suite shares the
// host with every other package's tests, and hook tests that wait for a store
// fetch or a query to settle missed that second without anything being wrong
// (different ones on each run). Wait longer; a real hang still fails.
configure({ asyncUtilTimeout: 5_000 });
