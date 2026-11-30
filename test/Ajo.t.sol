// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ajo, IERC20} from "../src/Ajo.sol";

contract MockToken {
    string public name = "Mock USD8";
    string public symbol = "mUSD8";
    uint8 public decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public feeBps; // > 0 simulates a fee-on-transfer token

    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function setFee(uint256 bps) external { feeBps = bps; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _move(msg.sender, to, a); return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }
    function _move(address f, address to, uint256 a) internal {
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        uint256 fee = a * feeBps / 10_000;
        balanceOf[to] += a - fee;
    }
}

contract AjoTest is Test {
    Ajo ajo;
    MockToken usd;
    address ada = makeAddr("ada");
    address bisi = makeAddr("bisi");
    address chidi = makeAddr("chidi");
    address keeper = makeAddr("keeper");
    uint96 constant C = 10e6;     // 10 tokens a round
    uint96 constant FEE = 1e6;    // 1 token late fee
    uint32 constant ROUND = 1 days;
    uint32 constant GRACE = 6 hours;

    function setUp() public {
        ajo = new Ajo();
        usd = new MockToken();
        address[3] memory who = [ada, bisi, chidi];
        for (uint256 i = 0; i < 3; i++) {
            usd.mint(who[i], 1_000e6);
            vm.prank(who[i]);
            usd.approve(address(ajo), type(uint256).max);
        }
    }

    function _circle() internal returns (uint256 id) {
        vm.prank(ada);
        id = ajo.createCircle("Oja Oba traders", IERC20(address(usd)), C, FEE, ROUND, GRACE, 3);
        vm.prank(bisi); ajo.join(id);
        vm.prank(chidi); ajo.join(id);
        vm.prank(ada); ajo.start(id);
    }

    function _recipient(uint256 id, uint256 round) internal view returns (address) {
        (address[] memory m, uint8[] memory order,) = ajo.getMembers(id);
        return m[order[round]];
    }

    function _payAll(uint256 id) internal {
        vm.prank(ada); ajo.contribute(id);
        vm.prank(bisi); ajo.contribute(id);
        vm.prank(chidi); ajo.contribute(id);
    }

    // ------------------------------------------------------------- lifecycle

    function test_fullCircle_everyoneEndsWhereTheyStarted() public {
        uint256 id = _circle();
        for (uint256 r = 0; r < 3; r++) {
            address to = _recipient(id, r);
            uint256 before = usd.balanceOf(to);
            _payAll(id);
            ajo.payout(id); // anyone can call it once everyone has paid
            assertEq(usd.balanceOf(to), before + 3 * C - C, "recipient nets two contributions");
        }
        (,,,,,,, Ajo.State state,,,,, uint256 total,) = ajo.getCircle(id);
        assertEq(uint8(state), uint8(Ajo.State.Done));
        assertEq(total, 9 * C);
        assertEq(usd.balanceOf(ada), 1_000e6);
        assertEq(usd.balanceOf(bisi), 1_000e6);
        assertEq(usd.balanceOf(chidi), 1_000e6);
        assertEq(usd.balanceOf(address(ajo)), 0);
    }

    function test_eachMemberIsPaidExactlyOnce() public {
        uint256 id = _circle();
        (, uint8[] memory order,) = ajo.getMembers(id);
        bool[3] memory seen;
        for (uint256 r = 0; r < 3; r++) { assertFalse(seen[order[r]]); seen[order[r]] = true; }
    }

    function test_cannotPayTwice() public {
        uint256 id = _circle();
        vm.startPrank(ada);
        ajo.contribute(id);
        vm.expectRevert(Ajo.AlreadyPaid.selector);
        ajo.contribute(id);
        vm.stopPrank();
    }

    function test_nonMemberCannotPay() public {
        uint256 id = _circle();
        vm.prank(keeper);
        vm.expectRevert(Ajo.NotMember.selector);
        ajo.contribute(id);
    }

    function test_latePaymentAddsTheFee() public {
        uint256 id = _circle();
        vm.warp(block.timestamp + ROUND + 1);
        (uint256 amount, bool late) = ajo.owed(id, bisi);
        assertEq(amount, C + FEE);
        assertTrue(late);
        uint256 before = usd.balanceOf(bisi);
        vm.prank(bisi); ajo.contribute(id);
        assertEq(before - usd.balanceOf(bisi), C + FEE);
    }

    function test_payoutWaitsForDuePlusGrace() public {
        uint256 id = _circle();
        vm.prank(ada); ajo.contribute(id);
        vm.prank(bisi); ajo.contribute(id);
        vm.expectRevert(Ajo.RoundNotReady.selector);
        ajo.payout(id);
        vm.warp(block.timestamp + ROUND + GRACE);
        vm.expectRevert(Ajo.RoundNotReady.selector);
        ajo.payout(id);
        vm.warp(block.timestamp + 1);
        ajo.payout(id); // chidi never paid: the round still pays out
        (,, uint8[] memory missed) = ajo.getMembers(id);
        assertEq(missed[2], 1, "chidi's miss is recorded");
        assertEq(missed[0] + missed[1], 0);
    }

    function test_shortRoundPaysWhatWasCollected() public {
        uint256 id = _circle();
        address to = _recipient(id, 0);
        vm.prank(ada); ajo.contribute(id);
        vm.warp(block.timestamp + ROUND + GRACE + 1);
        uint256 before = usd.balanceOf(to);
        ajo.payout(id);
        assertEq(usd.balanceOf(to) - before, C);
    }

    function test_onlyCreatorStarts_andNeedsTwoMembers() public {
        vm.prank(ada);
        uint256 id = ajo.createCircle("solo", IERC20(address(usd)), C, 0, ROUND, 0, 3);
        vm.prank(ada);
        vm.expectRevert(Ajo.NotEnoughMembers.selector);
        ajo.start(id);
        vm.prank(bisi); ajo.join(id);
        vm.prank(bisi);
        vm.expectRevert(Ajo.NotCreator.selector);
        ajo.start(id);
    }

    function test_badCirclesAreRejected() public {
        vm.startPrank(ada);
        vm.expectRevert(Ajo.BadName.selector);
        ajo.createCircle("", IERC20(address(usd)), C, 0, ROUND, 0, 3);
        vm.expectRevert(Ajo.BadAmount.selector);
        ajo.createCircle("x", IERC20(address(usd)), 0, 0, ROUND, 0, 3);
        vm.expectRevert(Ajo.BadAmount.selector);
        ajo.createCircle("x", IERC20(address(usd)), C, C + 1, ROUND, 0, 3);
        vm.expectRevert(Ajo.BadCapacity.selector);
        ajo.createCircle("x", IERC20(address(usd)), C, 0, ROUND, 0, 13);
        vm.expectRevert(Ajo.BadSchedule.selector);
        ajo.createCircle("x", IERC20(address(usd)), C, 0, 59, 0, 3);
        vm.expectRevert(Ajo.BadSchedule.selector);
        ajo.createCircle("x", IERC20(address(usd)), C, 0, ROUND, ROUND + 1, 3);
        vm.stopPrank();
    }

    function test_fullCircleRejectsJoin_andStartedCircleRejectsJoin() public {
        uint256 id = _circle();
        vm.prank(keeper);
        vm.expectRevert(Ajo.NotForming.selector);
        ajo.join(id);
    }

    function test_feeOnTransferTokenIsRefused() public {
        uint256 id = _circle();
        usd.setFee(100);
        vm.prank(ada);
        vm.expectRevert(Ajo.AmountMismatch.selector);
        ajo.contribute(id);
    }

    // ------------------------------------------------------------- mandates

    function _grant(uint256 id, address member, uint96 perPull, uint96 cap, uint64 expiry) internal {
        vm.prank(member);
        ajo.grantMandate(id, keeper, perPull, cap, expiry);
    }

    function test_agentCollectsWithinMandate() public {
        uint256 id = _circle();
        _grant(id, bisi, C, 3 * C, uint64(block.timestamp + 30 days));
        uint256 before = usd.balanceOf(bisi);
        vm.prank(keeper);
        ajo.collect(id, bisi);
        assertEq(before - usd.balanceOf(bisi), C);
        (, , , uint96 spent, , ) = ajo.mandates(id, bisi);
        assertEq(spent, C);
        vm.prank(keeper);
        vm.expectRevert(Ajo.AlreadyPaid.selector);
        ajo.collect(id, bisi);
    }

    function test_onlyTheNamedAgentCanCollect() public {
        uint256 id = _circle();
        _grant(id, bisi, C, 3 * C, uint64(block.timestamp + 30 days));
        vm.prank(chidi);
        vm.expectRevert(Ajo.NotAgent.selector);
        ajo.collect(id, bisi);
    }

    function test_noMandateNoCollection() public {
        uint256 id = _circle();
        vm.prank(keeper);
        vm.expectRevert(Ajo.NoMandate.selector);
        ajo.collect(id, chidi);
    }

    function test_perPullCapBlocksTheLateFee() public {
        uint256 id = _circle();
        _grant(id, bisi, C, 3 * C, uint64(block.timestamp + 30 days)); // on-time only
        vm.warp(block.timestamp + ROUND + 1);
        vm.prank(keeper);
        vm.expectRevert(Ajo.OverPullCap.selector);
        ajo.collect(id, bisi);
        _grant(id, chidi, C + FEE, 3 * (C + FEE), uint64(block.timestamp + 30 days)); // late fee allowed
        vm.prank(keeper);
        ajo.collect(id, chidi);
    }

    function test_totalCapStopsCollection() public {
        uint256 id = _circle();
        _grant(id, bisi, C, C, uint64(block.timestamp + 30 days)); // one round only
        vm.prank(keeper); ajo.collect(id, bisi);
        vm.prank(ada); ajo.contribute(id);
        vm.prank(chidi); ajo.contribute(id);
        ajo.payout(id);
        vm.prank(keeper);
        vm.expectRevert(Ajo.OverTotalCap.selector);
        ajo.collect(id, bisi);
    }

    function test_revokeTakesEffectImmediately() public {
        uint256 id = _circle();
        _grant(id, bisi, C, 3 * C, uint64(block.timestamp + 30 days));
        vm.prank(bisi); ajo.revokeMandate(id);
        vm.prank(keeper);
        vm.expectRevert(Ajo.NoMandate.selector);
        ajo.collect(id, bisi);
        vm.prank(bisi);
        vm.expectRevert(Ajo.NoMandate.selector);
        ajo.revokeMandate(id);
    }

    function test_expiredMandateCannotCollect() public {
        uint256 id = _circle();
        _grant(id, bisi, C, 3 * C, uint64(block.timestamp + 1 hours));
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(keeper);
        vm.expectRevert(Ajo.MandateExpired.selector);
        ajo.collect(id, bisi);
    }

    function test_badMandatesAreRejected() public {
        uint256 id = _circle();
        vm.startPrank(bisi);
        vm.expectRevert(Ajo.BadMandate.selector);
        ajo.grantMandate(id, address(0), C, C, uint64(block.timestamp + 1 days));
        vm.expectRevert(Ajo.BadMandate.selector);
        ajo.grantMandate(id, bisi, C, C, uint64(block.timestamp + 1 days)); // self
        vm.expectRevert(Ajo.BadMandate.selector);
        ajo.grantMandate(id, keeper, C - 1, C, uint64(block.timestamp + 1 days)); // below contribution
        vm.expectRevert(Ajo.BadMandate.selector);
        ajo.grantMandate(id, keeper, C, C - 1, uint64(block.timestamp + 1 days)); // cap below per-pull
        vm.expectRevert(Ajo.BadMandate.selector);
        ajo.grantMandate(id, keeper, C, C, uint64(block.timestamp)); // already expired
        vm.stopPrank();
        vm.prank(keeper);
        vm.expectRevert(Ajo.NotMember.selector);
        ajo.grantMandate(id, bisi, C, C, uint64(block.timestamp + 1 days));
    }

    function test_mandateIsScopedToOneCircle() public {
        uint256 a = _circle();
        uint256 b = _circle();
        _grant(a, bisi, C, 3 * C, uint64(block.timestamp + 30 days));
        vm.prank(keeper);
        vm.expectRevert(Ajo.NoMandate.selector);
        ajo.collect(b, bisi);
    }

    function test_autopayCircleRunsToTheEnd() public {
        uint256 id = _circle();
        address[3] memory who = [ada, bisi, chidi];
        for (uint256 i = 0; i < 3; i++) _grant(id, who[i], C, 3 * C, uint64(block.timestamp + 30 days));
        for (uint256 r = 0; r < 3; r++) {
            for (uint256 i = 0; i < 3; i++) { vm.prank(keeper); ajo.collect(id, who[i]); }
            ajo.payout(id);
            vm.warp(block.timestamp + ROUND);
        }
        for (uint256 i = 0; i < 3; i++) {
            assertEq(usd.balanceOf(who[i]), 1_000e6);
            (, , , uint96 spent, , ) = ajo.mandates(id, who[i]);
            assertEq(spent, 3 * C);
        }
        assertEq(usd.balanceOf(keeper), 0, "the agent never holds funds");
    }

    // ------------------------------------------------------------- fuzz

    function testFuzz_drawOrderIsAPermutation(bytes32 seed, uint8 n) public view {
        n = uint8(bound(n, 2, 12));
        uint8[] memory order = ajo.drawOrder(seed, n);
        uint256 seen;
        for (uint256 i = 0; i < n; i++) {
            assertLt(order[i], n);
            assertEq(seen & (1 << order[i]), 0);
            seen |= 1 << order[i];
        }
    }

    function testFuzz_moneyIsConserved(uint8 payersMask, uint32 lateBy) public {
        uint256 id = _circle();
        lateBy = uint32(bound(lateBy, 0, ROUND));
        vm.warp(block.timestamp + lateBy);
        address[3] memory who = [ada, bisi, chidi];
        uint256 paid;
        for (uint256 i = 0; i < 3; i++) {
            if (payersMask & (1 << i) == 0) continue;
            (uint256 amt,) = ajo.owed(id, who[i]);
            vm.prank(who[i]); ajo.contribute(id);
            paid += amt;
        }
        vm.warp(block.timestamp + 2 * ROUND);
        address to = _recipient(id, 0);
        uint256 before = usd.balanceOf(to);
        ajo.payout(id);
        assertEq(usd.balanceOf(to) - before, paid, "the recipient gets exactly what was paid in");
        assertEq(usd.balanceOf(address(ajo)), 0);
    }
}
