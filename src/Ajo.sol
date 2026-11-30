// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title Ajo: rotating savings circles with capped, revocable autopay mandates.
/// @notice An ajo (esusu, susu, ROSCA) is a group that pays a fixed amount every round; each round the whole pot
/// goes to the next member in a payout order. This contract holds the pot instead of a person:
///  - Members join a forming circle; `start` draws the payout order from public data and fixes the schedule.
///  - Each round a member pays by hand (`contribute`) or through an autopay mandate (`collect`).
///  - `payout` sends the round's pot to its recipient once everyone has paid, or after the due time plus grace.
///    Anyone can call it, so one missing member cannot freeze the circle; misses are recorded on chain.
/// An autopay mandate lets one named agent (a keeper bot, a family member, a cooperative's treasurer) pull a
/// member's contribution, but only for that circle, only up to `maxPerPull` per round and `totalCap` overall,
/// only before `expiry`, and only while the member has not revoked it. The ERC-20 allowance goes to this
/// contract; the mandate decides who may spend it and how much.
contract Ajo {
    // ------------------------------------------------------------------ limits
    uint256 public constant MIN_MEMBERS = 2;
    uint256 public constant MAX_MEMBERS = 12;
    uint256 public constant MAX_NAME_LEN = 32;
    uint32 public constant MIN_ROUND_SECS = 60;
    uint32 public constant MAX_ROUND_SECS = 400 days;

    enum State { Forming, Active, Done }

    struct Circle {
        address creator;
        IERC20 token;
        uint96 contribution;   // per member per round, in token units
        uint96 lateFee;        // added when paid after the due time; at most the contribution
        uint32 roundSecs;
        uint32 graceSecs;      // after the due time, before an incomplete round can be paid out
        uint8 capacity;
        State state;
        uint8 round;           // current round, 0-based
        uint16 paidMask;       // bit i = member i paid this round
        uint64 startTs;
        uint128 pot;           // collected for the current round, not yet paid out
        uint128 totalPaidOut;
        string name;
        address[] members;
        uint8[] order;         // order[r] = index of the member paid in round r
        uint8[] missed;        // rounds each member missed
    }

    struct Mandate {
        address agent;        // the only address that may call collect for this member
        uint96 maxPerPull;    // cap on a single collection (contribution, or contribution + late fee)
        uint96 totalCap;      // cap on everything this mandate may ever collect
        uint96 spent;         // collected so far under this mandate
        uint64 expiry;        // unix time after which the mandate is dead
        bool active;          // false once revoked (or never granted)
    }

    Circle[] internal circles;
    mapping(uint256 => mapping(address => Mandate)) public mandates;
    uint256 private locked = 1;

    // ------------------------------------------------------------------ events
    event CircleCreated(uint256 indexed id, address indexed creator, address token, uint256 contribution, uint256 capacity, string name);
    event Joined(uint256 indexed id, address indexed member, uint256 index);
    event Started(uint256 indexed id, uint256 startTs, uint8[] order);
    event Contributed(uint256 indexed id, uint256 indexed round, address indexed member, uint256 amount, bool late, address by);
    event PaidOut(uint256 indexed id, uint256 indexed round, address indexed recipient, uint256 amount, uint16 missedMask);
    event Finished(uint256 indexed id, uint256 totalPaidOut);
    event MandateGranted(uint256 indexed id, address indexed member, address indexed agent, uint256 maxPerPull, uint256 totalCap, uint256 expiry);
    event MandateRevoked(uint256 indexed id, address indexed member, address indexed agent);

    // ------------------------------------------------------------------ errors
    error BadName();
    error BadAmount();
    error BadCapacity();
    error BadSchedule();
    error NoCircle();
    error NotForming();
    error NotActive();
    error AlreadyMember();
    error NotMember();
    error CircleFull();
    error NotCreator();
    error NotEnoughMembers();
    error AlreadyPaid();
    error RoundNotReady();
    error TransferFailed();
    error AmountMismatch();
    error Reentrancy();
    error NoMandate();
    error NotAgent();
    error MandateExpired();
    error OverPullCap();
    error OverTotalCap();
    error BadMandate();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    // ------------------------------------------------------------------ circle lifecycle

    /// @notice Create a circle. The creator joins as the first member.
    function createCircle(
        string calldata name,
        IERC20 token,
        uint96 contribution,
        uint96 lateFee,
        uint32 roundSecs,
        uint32 graceSecs,
        uint8 capacity
    ) external returns (uint256 id) {
        if (bytes(name).length == 0 || bytes(name).length > MAX_NAME_LEN) revert BadName();
        if (address(token) == address(0) || contribution == 0 || lateFee > contribution) revert BadAmount();
        if (capacity < MIN_MEMBERS || capacity > MAX_MEMBERS) revert BadCapacity();
        if (roundSecs < MIN_ROUND_SECS || roundSecs > MAX_ROUND_SECS || graceSecs > roundSecs) revert BadSchedule();

        id = circles.length;
        Circle storage c = circles.push();
        c.creator = msg.sender;
        c.token = token;
        c.contribution = contribution;
        c.lateFee = lateFee;
        c.roundSecs = roundSecs;
        c.graceSecs = graceSecs;
        c.capacity = capacity;
        c.name = name;
        emit CircleCreated(id, msg.sender, address(token), contribution, capacity, name);
        _join(id, c, msg.sender);
    }

    function join(uint256 id) external {
        Circle storage c = _circle(id);
        if (c.state != State.Forming) revert NotForming();
        _join(id, c, msg.sender);
    }

    /// @notice Creator starts a forming circle: the payout order is drawn and round 0 begins now.
    /// @dev The order is a Fisher-Yates shuffle seeded by this contract, the circle id, every member address, the
    /// previous block's hash and prevrandao (always 0 on Aevum testnet today, so the block hash carries the entropy).
    /// Anyone can recompute it from the Started event's block. It is fair against a careless creator, not against a
    /// creator who times the start block; the payout order is public before anyone pays.
    function start(uint256 id) external {
        Circle storage c = _circle(id);
        if (msg.sender != c.creator) revert NotCreator();
        if (c.state != State.Forming) revert NotForming();
        uint256 n = c.members.length;
        if (n < MIN_MEMBERS) revert NotEnoughMembers();

        bytes32 seed = keccak256(abi.encode(address(this), id, c.members, blockhash(block.number - 1), block.prevrandao));
        uint8[] memory order = drawOrder(seed, n);
        c.order = order;
        c.startTs = uint64(block.timestamp);
        c.state = State.Active;
        emit Started(id, block.timestamp, order);
    }

    /// @notice Pay this round's contribution yourself (plus the late fee if past due).
    function contribute(uint256 id) external nonReentrant {
        Circle storage c = _circle(id);
        uint256 idx = _memberIndex(c, msg.sender);
        (uint256 amount, bool late) = _owed(c, idx);
        _pull(c, msg.sender, amount);
        _markPaid(id, c, idx, msg.sender, amount, late, msg.sender);
    }

    /// @notice Pay out the round to its recipient. Anyone may call it once every member has paid, or once the
    /// round is past its due time plus grace (unpaid members are recorded as missed).
    function payout(uint256 id) external nonReentrant {
        Circle storage c = _circle(id);
        if (c.state != State.Active) revert NotActive();
        uint256 n = c.members.length;
        uint16 full = uint16((1 << n) - 1);
        if (c.paidMask != full && block.timestamp <= roundDue(id) + c.graceSecs) revert RoundNotReady();

        uint16 missedMask = ~c.paidMask & full;
        for (uint256 i = 0; i < n; i++) {
            if (missedMask & (1 << i) != 0) c.missed[i] += 1;
        }
        uint256 round = c.round;
        address recipient = c.members[c.order[round]];
        uint256 amount = c.pot;

        // effects first, then the transfer
        c.pot = 0;
        c.totalPaidOut += uint128(amount);
        c.paidMask = 0;
        c.round = uint8(round + 1);
        if (round + 1 >= n) c.state = State.Done;

        if (amount > 0 && !_safeTransfer(c.token, recipient, amount)) revert TransferFailed();
        emit PaidOut(id, round, recipient, amount, missedMask);
        if (c.state == State.Done) emit Finished(id, c.totalPaidOut);
    }

    // ------------------------------------------------------------------ autopay mandates

    /// @notice Let `agent` collect your contribution in circle `id`, within the given caps, until `expiry`.
    /// Granting again replaces the previous mandate (and resets its spent counter).
    function grantMandate(uint256 id, address agent, uint96 maxPerPull, uint96 totalCap, uint64 expiry) external {
        Circle storage c = _circle(id);
        _memberIndex(c, msg.sender);
        if (c.state == State.Done) revert NotActive();
        if (agent == address(0) || agent == msg.sender || maxPerPull < c.contribution || totalCap < maxPerPull || expiry <= block.timestamp) {
            revert BadMandate();
        }
        mandates[id][msg.sender] = Mandate(agent, maxPerPull, totalCap, 0, expiry, true);
        emit MandateGranted(id, msg.sender, agent, maxPerPull, totalCap, expiry);
    }

    /// @notice Revoke your mandate in circle `id`. Takes effect immediately.
    function revokeMandate(uint256 id) external {
        Mandate storage m = mandates[id][msg.sender];
        if (!m.active) revert NoMandate();
        m.active = false;
        emit MandateRevoked(id, msg.sender, m.agent);
    }

    /// @notice The mandate's agent collects `member`'s contribution for the current round.
    function collect(uint256 id, address member) external nonReentrant {
        Circle storage c = _circle(id);
        Mandate storage m = mandates[id][member];
        if (!m.active) revert NoMandate();
        if (msg.sender != m.agent) revert NotAgent();
        if (block.timestamp > m.expiry) revert MandateExpired();
        uint256 idx = _memberIndex(c, member);
        (uint256 amount, bool late) = _owed(c, idx);
        if (amount > m.maxPerPull) revert OverPullCap();
        if (uint256(m.spent) + amount > m.totalCap) revert OverTotalCap();
        m.spent += uint96(amount);
        _pull(c, member, amount);
        _markPaid(id, c, idx, member, amount, late, msg.sender);
    }

    // ------------------------------------------------------------------ views

    function circleCount() external view returns (uint256) { return circles.length; }

    /// @notice When the current round is due: start + (round + 1) * roundSecs.
    function roundDue(uint256 id) public view returns (uint256) {
        Circle storage c = _circle(id);
        return uint256(c.startTs) + (uint256(c.round) + 1) * c.roundSecs;
    }

    function getCircle(uint256 id) external view returns (
        address creator, address token, uint256 contribution, uint256 lateFee, uint256 roundSecs, uint256 graceSecs,
        uint256 capacity, State state, uint256 round, uint16 paidMask, uint256 startTs, uint256 pot, uint256 totalPaidOut,
        string memory name
    ) {
        Circle storage c = _circle(id);
        return (c.creator, address(c.token), c.contribution, c.lateFee, c.roundSecs, c.graceSecs, c.capacity, c.state,
            c.round, c.paidMask, c.startTs, c.pot, c.totalPaidOut, c.name);
    }

    function getMembers(uint256 id) external view returns (address[] memory members, uint8[] memory order, uint8[] memory missed) {
        Circle storage c = _circle(id);
        return (c.members, c.order, c.missed);
    }

    /// @notice What `member` owes right now for the current round, and whether it is late. 0 if already paid.
    function owed(uint256 id, address member) external view returns (uint256 amount, bool late) {
        Circle storage c = _circle(id);
        uint256 idx = _memberIndex(c, member);
        if (c.state != State.Active || c.paidMask & (1 << idx) != 0) return (0, false);
        return _amount(c);
    }

    /// @notice Deterministic Fisher-Yates shuffle of 0..n-1 from `seed`.
    function drawOrder(bytes32 seed, uint256 n) public pure returns (uint8[] memory order) {
        order = new uint8[](n);
        for (uint256 i = 0; i < n; i++) order[i] = uint8(i);
        for (uint256 i = n - 1; i > 0; i--) {
            uint256 j = uint256(keccak256(abi.encode(seed, i))) % (i + 1);
            (order[i], order[j]) = (order[j], order[i]);
        }
    }

    // ------------------------------------------------------------------ internals

    function _circle(uint256 id) internal view returns (Circle storage) {
        if (id >= circles.length) revert NoCircle();
        return circles[id];
    }

    function _memberIndex(Circle storage c, address who) internal view returns (uint256) {
        for (uint256 i = 0; i < c.members.length; i++) if (c.members[i] == who) return i;
        revert NotMember();
    }

    function _join(uint256 id, Circle storage c, address who) internal {
        for (uint256 i = 0; i < c.members.length; i++) if (c.members[i] == who) revert AlreadyMember();
        if (c.members.length >= c.capacity) revert CircleFull();
        c.members.push(who);
        c.missed.push(0);
        emit Joined(id, who, c.members.length - 1);
    }

    function _amount(Circle storage c) internal view returns (uint256, bool) {
        uint256 due = uint256(c.startTs) + (uint256(c.round) + 1) * c.roundSecs;
        if (block.timestamp > due) return (uint256(c.contribution) + c.lateFee, true);
        return (c.contribution, false);
    }

    function _owed(Circle storage c, uint256 idx) internal view returns (uint256, bool) {
        if (c.state != State.Active) revert NotActive();
        if (c.paidMask & (1 << idx) != 0) revert AlreadyPaid();
        return _amount(c);
    }

    /// Pull exactly `amount` from `from`; rejects fee-on-transfer tokens by checking what arrived.
    function _pull(Circle storage c, address from, uint256 amount) internal {
        uint256 before = c.token.balanceOf(address(this));
        (bool ok, bytes memory ret) = address(c.token).call(abi.encodeCall(IERC20.transferFrom, (from, address(this), amount)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        if (c.token.balanceOf(address(this)) - before != amount) revert AmountMismatch();
    }

    function _markPaid(uint256 id, Circle storage c, uint256 idx, address member, uint256 amount, bool late, address by) internal {
        c.paidMask |= uint16(1 << idx);
        c.pot += uint128(amount);
        emit Contributed(id, c.round, member, amount, late, by);
    }

    function _safeTransfer(IERC20 token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }
}
